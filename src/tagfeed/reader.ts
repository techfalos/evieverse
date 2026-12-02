import type { HotStore } from '../storage/index.js';
import { utcDay } from '../time.js';
import { Lru, TtlCache } from '../util.js';
import { dayKey, LAYOUT_VERSION, manifestKey, unpackDay } from './layout.js';
import type { DayRef, Head, IndexEntry, Manifest } from './layout.types.js';
import { readHead, readJson } from './read.js';
import type { Candidate, OpenTag, Span, TagView } from './reader.types.js';

/**
 * Read side of the feed index. Uses only Redis: no database access. Everything it reads but the
 * head is immutable, and held in memory: a tag's manifest and day indexes are read once, and again
 * only when the compactor has swapped the head to new ones, which is when a write shows. Every
 * request reads the index its tag's head names at that moment: a feed's later pages read the index
 * as it is by then, not the one its first page read.
 */
export class TagFeedReader {
  private readonly heads: TtlCache<Head>;
  private readonly manifests: Lru<Promise<Manifest | null>>;
  private readonly days: Lru<Promise<Candidate[] | null>>;

  constructor(
    private readonly hot: HotStore,
    opts: { headCacheMs: number; indexCacheSize: number },
    now: () => number = Date.now,
  ) {
    this.heads = new TtlCache(opts.headCacheMs, now);
    this.manifests = new Lru(opts.indexCacheSize);
    this.days = new Lru(opts.indexCacheSize * 100); // 100 day indexes kept per cached tag (a tag holds up to one per retained day)
  }

  /** A tag that was never compacted reads as empty. */
  head(tag: string): Promise<Head> {
    return this.heads.get(tag, () => readHead(this.hot, tag));
  }

  private manifest(tag: string, id: string): Promise<Manifest | null> {
    const key = manifestKey(tag, id);
    let m = this.manifests.get(key);
    if (!m) {
      m = readJson<Manifest>(this.hot, key);
      void m.then((v) => v ?? this.manifests.delete(key), () => this.manifests.delete(key));
      this.manifests.set(key, m);
    }
    return m;
  }

  /**
   * Each day's entries, in index order; null for a day whose index has expired. One MGET for the
   * uncached days. `v` is the version of the layout the days are of, which their manifest says: a
   * day index is of one version for good, as its key is written once.
   */
  private dayEntries(tag: string, refs: DayRef[], v: number): Promise<(Candidate[] | null)[]> {
    const keys = refs.map((d) => dayKey(tag, d.gen));
    const cached = keys.map((k) => this.days.get(k));
    const missing = keys.filter((_, i) => !cached[i]);
    const loaded = missing.length ? this.hot.mget(missing) : Promise.resolve([]);
    let next = 0;
    return Promise.all(
      keys.map((key, i) => {
        if (cached[i]) return cached[i]!;
        const j = next++;
        const p = loaded.then((bufs) =>
          bufs[j]
            ? unpackDay(bufs[j]!, v).map(
                ({ contentId, createdAt, likes, views, dislikes, aiGenerated, moderated, repost }: IndexEntry): Candidate => ({ contentId, createdAt, likes, views, dislikes, aiGenerated, moderated, repost }),
              )
            : null,
        );
        void p.then((v) => v ?? this.days.delete(key), () => this.days.delete(key));
        this.days.set(key, p);
        return p;
      }),
    );
  }

  /**
   * Every post of a tag in its index: the day indexes of the manifest its head names. With a
   * `span`, only the days it reaches, which are all that can hold an entry of it: an entry is in
   * the index of the UTC day of its own time, whether that is its content's creation or a repost
   * (the compactor's `rebuilt`). So a feed of the past 24 hours reads two days of a tag's index
   * at most, however many the tag keeps, and one of them that is missing fails only a feed that
   * reaches it. What is returned is those days whole: the caller keeps the entries of the span.
   */
  async view(tag: string, span?: Span): Promise<TagView> {
    const open = await this.open(tag);
    const days = span ? open.days.filter(({ day }) => day >= utcDay(span.from) && day <= utcDay(span.to)) : open.days;
    return { tag, candidates: await this.loadDays(open, days) };
  }

  /** The tag's head and its manifest, without loading any day index. */
  async open(tag: string): Promise<OpenTag> {
    const id = (await this.head(tag)).manifest;
    const manifest = id ? await this.manifest(tag, id) : null;
    if (id && !manifest) throw new Error(`manifest ${id} of #${tag} is missing`);
    return { tag, v: manifest?.v ?? LAYOUT_VERSION, days: manifest?.days ?? [] };
  }

  /** The entries of some of an open tag's day indexes, in index order. */
  async loadDays(open: OpenTag, refs: DayRef[]): Promise<Candidate[]> {
    const days = await this.dayEntries(open.tag, refs, open.v);
    if (days.includes(null)) throw new Error(`a day index of #${open.tag} is missing`);
    return days.flatMap((entries) => entries!);
  }
}
