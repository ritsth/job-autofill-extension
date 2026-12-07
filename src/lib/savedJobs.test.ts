import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addJob,
  deleteJob,
  getActiveJob,
  getSavedJobs,
  isJobTextTruncated,
  jobUrlKey,
  MAX_JOBS,
  MAX_TEXT,
  onSavedJobsChanged,
  setActiveJob,
  type SavedJob,
  type SavedJobsState,
} from './savedJobs';
import { saveJobNotice } from '../popup/notices';

const STORAGE_KEY = 'savedJobs';

// Minimal in-memory chrome.storage.local: enough for get/set with one key.
// Shared by every suite below so each starts from empty storage.
let store: Record<string, unknown>;
type StorageChangeListener = (
  changes: { [key: string]: chrome.storage.StorageChange },
  area: string,
) => void;
let storageChangeListeners: Set<StorageChangeListener>;

beforeEach(() => {
  store = {};
  storageChangeListeners = new Set();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: store[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        }),
      },
      onChanged: {
        addListener: vi.fn((listener: StorageChangeListener) => {
          storageChangeListeners.add(listener);
        }),
        removeListener: vi.fn((listener: StorageChangeListener) => {
          storageChangeListeners.delete(listener);
        }),
      },
    },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What actually landed in storage, rather than a function's return value. */
function persisted(): SavedJobsState {
  return store[STORAGE_KEY] as SavedJobsState;
}

/** Seeds storage directly, bypassing addJob. */
function seed(state: SavedJobsState): void {
  store[STORAGE_KEY] = state;
}

function emitStorageChange(
  changes: { [key: string]: chrome.storage.StorageChange },
  area: string,
): void {
  for (const listener of storageChangeListeners) listener(changes, area);
}

function job(overrides: Partial<SavedJob> = {}): SavedJob {
  return {
    id: 'id-1',
    company: 'Acme',
    role: 'Engineer',
    url: 'https://x',
    text: 'posting',
    savedAt: 1,
    ...overrides,
  };
}

const partial = (text = 'short posting') => ({
  company: 'Acme',
  role: 'Engineer',
  url: 'https://x',
  text,
});

describe('isJobTextTruncated — save cap boundary', () => {
  it('is false at or below the cap', () => {
    expect(isJobTextTruncated('')).toBe(false);
    expect(isJobTextTruncated('a'.repeat(MAX_TEXT - 1))).toBe(false);
    expect(isJobTextTruncated('a'.repeat(MAX_TEXT))).toBe(false);
  });

  it('is true one character past the cap', () => {
    expect(isJobTextTruncated('a'.repeat(MAX_TEXT + 1))).toBe(true);
  });
});

describe('addJob — storage-side truncation', () => {
  it('caps persisted text at MAX_TEXT and warns, for input one char over', async () => {
    const longText = 'a'.repeat(MAX_TEXT + 1);
    await addJob(partial(longText));

    // Assert what actually landed in storage, not just addJob's return value —
    // a regression could return the right shape while persisting something else.
    expect(persisted().jobs[0].text).toBe(longText.slice(0, MAX_TEXT));
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${MAX_TEXT + 1} to ${MAX_TEXT}`),
    );
  });

  it('does not warn and stores text unchanged when under the cap', async () => {
    await addJob(partial('short posting'));

    expect(persisted().jobs[0].text).toBe('short posting');
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('addJob — ordering and active selection', () => {
  it('prepends the new job and makes it active', async () => {
    const first = await addJob(partial('first'));
    const second = await addJob({ ...partial('second'), url: 'https://y' });

    expect(second.jobs.map((j) => j.text)).toEqual(['second', 'first']);
    // The newest job is the one AI tailoring should use.
    expect(second.activeId).toBe(second.jobs[0].id);
    expect(second.activeId).not.toBe(first.activeId);
    expect(persisted().activeId).toBe(second.jobs[0].id);
  });

  it('stamps each job with a unique id and a savedAt time', async () => {
    const { jobs } = await addJob(partial());
    expect(jobs[0].id).toBeTruthy();
    expect(jobs[0].savedAt).toBeGreaterThan(0);

    const after = await addJob({ ...partial(), url: 'https://y' });
    expect(after.jobs[0].id).not.toBe(after.jobs[1].id);
  });
});

describe('addJob — duplicate URL', () => {
  it('keeps the list length and existing id unchanged', async () => {
    seed({ jobs: [job({ id: 'existing' })], activeId: null });

    const { jobs } = await addJob(partial('fresh capture'));

    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe('existing');
    expect(persisted().jobs).toHaveLength(1);
  });

  it('moves the existing entry to the front, refreshes savedAt, and makes it active', async () => {
    seed({
      jobs: [
        job({ id: 'other', url: 'https://other', savedAt: 2 }),
        job({ id: 'existing', savedAt: 1 }),
      ],
      activeId: 'other',
    });

    const result = await addJob({
      ...partial('fresh capture'),
      company: 'Updated Acme',
      role: 'Staff Engineer',
    });

    expect(result.jobs.map((saved) => saved.id)).toEqual(['existing', 'other']);
    expect(result.jobs[0].savedAt).toBeGreaterThan(1);
    expect(result.jobs[0]).toMatchObject({ company: 'Updated Acme', role: 'Staff Engineer' });
    expect(result.activeId).toBe('existing');
    expect(persisted().activeId).toBe('existing');
  });

  it('does not match a genuinely different URL', async () => {
    seed({ jobs: [job({ id: 'existing' })], activeId: 'existing' });

    const { jobs } = await addJob({ ...partial('another posting'), url: 'https://different' });

    expect(jobs).toHaveLength(2);
    expect(jobs[0].id).not.toBe('existing');
    expect(jobs[1].id).toBe('existing');
  });

  it('preserves the original captured text', async () => {
    seed({ jobs: [job({ id: 'existing', text: 'original posting' })], activeId: null });

    const { jobs } = await addJob(partial('later application form boilerplate'));

    expect(jobs[0].text).toBe('original posting');
  });

  it('preserves known company and role when a duplicate capture has blank metadata', async () => {
    seed({
      jobs: [job({ id: 'existing', company: 'Acme', role: 'Engineer' })],
      activeId: null,
    });

    const { jobs } = await addJob({ ...partial('fresh capture'), company: '', role: '' });

    expect(jobs[0]).toMatchObject({ company: 'Acme', role: 'Engineer' });
    expect(persisted().jobs[0]).toMatchObject({ company: 'Acme', role: 'Engineer' });
  });

  it('does not evict another job when the capped list already contains the URL', async () => {
    const existing = Array.from({ length: MAX_JOBS }, (_, i) =>
      job({ id: `old-${i}`, url: `https://old/${i}` }),
    );
    existing[MAX_JOBS - 1] = job({ id: 'duplicate', url: 'https://x' });
    seed({ jobs: existing, activeId: 'old-0' });

    const result = await addJob(partial('fresh capture'));

    expect(result.jobs).toHaveLength(MAX_JOBS);
    expect(result.jobs[0].id).toBe('duplicate');
    expect(result.evicted).toEqual([]);
    expect(result.jobs.some((saved) => saved.id === 'old-0')).toBe(true);
  });
});

describe('addJob — fragment and tracking parameters (#447)', () => {
  const board = 'https://job-boards.greenhouse.io/acme/jobs/123';

  it('saves the #app and tracking variants as one job', async () => {
    const urls = [
      board,
      `${board}#app`,
      `${board}?gh_src=abc&utm_source=linkedin`,
    ];
    let firstId = '';
    for (const url of urls) {
      const result = await addJob({ company: 'Acme', role: 'Engineer', url, text: 'posting' });
      firstId ||= result.jobs[0].id;
    }

    const saved = persisted().jobs;
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe(firstId);
    // Comparison uses the key. Storage keeps the full URL from the last capture.
    expect(saved[0].url).toBe(`${board}?gh_src=abc&utm_source=linkedin`);
  });

  it('keeps different gh_jid values as two jobs', async () => {
    await addJob({
      company: 'Acme',
      role: 'Engineer',
      url: `${board}?gh_jid=1`,
      text: 'one',
    });
    await addJob({
      company: 'Acme',
      role: 'Engineer',
      url: `${board}?gh_jid=2`,
      text: 'two',
    });

    expect(persisted().jobs).toHaveLength(2);
    expect(persisted().jobs.map((saved) => saved.url).sort()).toEqual([
      `${board}?gh_jid=1`,
      `${board}?gh_jid=2`,
    ]);
  });

  it('drops utm_* and gh_src but still stores the captured gh_jid URL', async () => {
    await addJob({
      company: 'Acme',
      role: 'Engineer',
      url: `${board}?gh_jid=1&utm_source=linkedin&gh_src=abc#app`,
      text: 'one',
    });
    await addJob({
      company: 'Acme',
      role: 'Engineer',
      url: `${board}?gh_jid=1`,
      text: 'again',
    });
    await addJob({
      company: 'Acme',
      role: 'Engineer',
      url: `${board}?gh_jid=2&utm_medium=email`,
      text: 'two',
    });

    const saved = persisted().jobs;
    expect(saved).toHaveLength(2);
    expect(saved.map((job) => job.url).sort()).toEqual([
      `${board}?gh_jid=1`,
      `${board}?gh_jid=2&utm_medium=email`,
    ]);
  });

  it('matches a retained query value containing ~ with and without tracking params', async () => {
    const baseUrl = 'https://example.com/jobs?jobId=eng~123';
    const trackedUrl = `${baseUrl}&utm_source=email`;

    const first = await addJob({ company: 'Acme', role: 'Engineer', url: baseUrl, text: 'posting' });
    await addJob({ company: 'Acme', role: 'Engineer', url: trackedUrl, text: 'later capture' });

    const saved = persisted().jobs;
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe(first.jobs[0].id);
    expect(saved[0].url).toBe(trackedUrl);
    expect(saved[0].text).toBe('posting');
  });

  it('keeps distinct postings with non-UTF-8 percent-encoded query values separate', async () => {
    const urlFe = 'https://example.com/jobs?jobId=%FE';
    const urlFf = 'https://example.com/jobs?jobId=%FF';

    await addJob({ company: 'Acme', role: 'Engineer', url: urlFe, text: 'first posting' });
    await addJob({ company: 'Acme', role: 'Engineer', url: urlFf, text: 'second posting' });

    const saved = persisted().jobs;
    expect(saved).toHaveLength(2);
    expect(saved.map((job) => job.url).sort()).toEqual([urlFe, urlFf]);
  });

  it('keeps postings distinct when a literal leading ? precedes gh_src in a param name', async () => {
    const urlOne = 'https://example.com/jobs?jobId=42&?gh_src=one';
    const urlTwo = 'https://example.com/jobs?jobId=42&?gh_src=two';

    await addJob({ company: 'Acme', role: 'Engineer', url: urlOne, text: 'first posting' });
    await addJob({ company: 'Acme', role: 'Engineer', url: urlTwo, text: 'second posting' });

    const saved = persisted().jobs;
    expect(saved).toHaveLength(2);
    expect(saved.map((job) => job.url).sort()).toEqual([urlOne, urlTwo]);
  });
});

describe('jobUrlKey (#447)', () => {
  it('returns the input when the string does not parse', () => {
    expect(jobUrlKey('not a url')).toBe('not a url');
  });

  it('serializes query values consistently whether or not tracking params are removed', () => {
    const baseUrl = 'https://example.com/jobs?jobId=eng~123';
    expect(jobUrlKey(baseUrl)).toBe(jobUrlKey(`${baseUrl}&utm_source=email`));
    expect(jobUrlKey(`${baseUrl}&utm_source=email`)).toBe(baseUrl);

    const encodedSpaceUrl = 'https://example.com/jobs?q=a%20b';
    expect(jobUrlKey(encodedSpaceUrl)).toBe(jobUrlKey(`${encodedSpaceUrl}&utm_x=1`));
    expect(jobUrlKey(`${encodedSpaceUrl}&utm_x=1`)).toBe(encodedSpaceUrl);
  });

  it('preserves raw encoding of retained query pairs including invalid UTF-8 bytes', () => {
    expect(jobUrlKey('https://example.com/jobs?jobId=%FE')).toBe(
      'https://example.com/jobs?jobId=%FE',
    );
    expect(jobUrlKey('https://example.com/jobs?jobId=%FF')).toBe(
      'https://example.com/jobs?jobId=%FF',
    );
    expect(jobUrlKey('https://example.com/jobs?jobId=%FE&utm_source=email')).toBe(
      'https://example.com/jobs?jobId=%FE',
    );
    expect(jobUrlKey('https://example.com/jobs?%75tm_source=email&gh_jid=1')).toBe(
      'https://example.com/jobs?gh_jid=1',
    );
    expect(jobUrlKey('https://example.com/jobs?')).toBe('https://example.com/jobs');
  });

  it('preserves a literal leading ? in parameter names while removing ordinary gh_src', () => {
    expect(jobUrlKey('https://example.com/jobs?jobId=42&?gh_src=one')).toBe(
      'https://example.com/jobs?jobId=42&?gh_src=one',
    );
    expect(jobUrlKey('https://example.com/jobs?jobId=42&?gh_src=one&gh_src=abc')).toBe(
      'https://example.com/jobs?jobId=42&?gh_src=one',
    );
    expect(jobUrlKey('https://example.com/jobs??utm_source=keep&utm_source=drop')).toBe(
      'https://example.com/jobs??utm_source=keep',
    );
  });
});

describe('addJob — MAX_JOBS eviction cap', () => {
  it('keeps at most MAX_JOBS, dropping the oldest', async () => {
    const existing = Array.from({ length: MAX_JOBS }, (_, i) =>
      job({ id: `old-${i}`, url: `https://old/${i}`, text: `old-${i}` }),
    );
    seed({ jobs: existing, activeId: 'old-0' });

    const { jobs } = await addJob(partial('newest'));

    expect(jobs).toHaveLength(MAX_JOBS);
    expect(jobs[0].text).toBe('newest');
    // The oldest (last in the list) is the one that falls off the end.
    expect(jobs.some((j) => j.id === `old-${MAX_JOBS - 1}`)).toBe(false);
    expect(jobs.some((j) => j.id === 'old-0')).toBe(true);
    expect(persisted().jobs).toHaveLength(MAX_JOBS);
  });

  it('does not evict while under the cap', async () => {
    seed({ jobs: [job({ id: 'a', url: 'https://other' })], activeId: 'a' });

    const { jobs } = await addJob(partial('newest'));

    expect(jobs).toHaveLength(2);
    expect(jobs.some((j) => j.id === 'a')).toBe(true);
  });

  it('reports the dropped job so the UI can say so', async () => {
    const existing = Array.from({ length: MAX_JOBS }, (_, i) =>
      job({ id: `old-${i}`, url: `https://old/${i}` }),
    );
    seed({ jobs: existing, activeId: 'old-0' });

    const { evicted } = await addJob(partial('newest'));

    // Without this the 21st save silently loses the oldest posting (#85).
    expect(evicted.map((j) => j.id)).toEqual([`old-${MAX_JOBS - 1}`]);
  });

  it('reports nothing evicted while under the cap', async () => {
    seed({ jobs: [job({ id: 'a', url: 'https://other' })], activeId: 'a' });

    expect((await addJob(partial('newest'))).evicted).toEqual([]);
  });
});

describe('getSavedJobs — defaults for missing or partial state', () => {
  it('returns empty defaults when storage is empty', async () => {
    expect(await getSavedJobs()).toEqual({ jobs: [], activeId: null });
  });

  it('fills in missing fields of a partial stored value', async () => {
    store[STORAGE_KEY] = { jobs: [job({ id: 'a' })] }; // no activeId
    expect(await getSavedJobs()).toEqual({ jobs: [job({ id: 'a' })], activeId: null });

    store[STORAGE_KEY] = { activeId: 'a' }; // no jobs
    expect(await getSavedJobs()).toEqual({ jobs: [], activeId: 'a' });
  });

  it('does not hand back a shared reference to the empty default', async () => {
    // A mutable module-level default could otherwise leak between calls.
    const first = await getSavedJobs();
    first.jobs.push(job());
    expect((await getSavedJobs()).jobs).toEqual([]);
  });
});

describe('onSavedJobsChanged', () => {
  it('calls back with the new saved-jobs state for local changes', () => {
    const callback = vi.fn();
    const next = { jobs: [job({ id: 'new' })], activeId: 'new' };
    onSavedJobsChanged(callback);

    emitStorageChange({ [STORAGE_KEY]: { newValue: next } }, 'local');

    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(next);
  });

  it('ignores saved-jobs changes from the sync area', () => {
    const callback = vi.fn();
    onSavedJobsChanged(callback);

    emitStorageChange({ [STORAGE_KEY]: { newValue: { jobs: [], activeId: null } } }, 'sync');

    expect(callback).not.toHaveBeenCalled();
  });

  it('ignores unrelated local storage changes', () => {
    const callback = vi.fn();
    onSavedJobsChanged(callback);

    emitStorageChange({ profile: { newValue: { name: 'Ada' } } }, 'local');

    expect(callback).not.toHaveBeenCalled();
  });

  it('uses empty defaults when the saved-jobs key is removed', () => {
    const callback = vi.fn();
    onSavedJobsChanged(callback);

    emitStorageChange({ [STORAGE_KEY]: { newValue: undefined } }, 'local');

    expect(callback).toHaveBeenCalledWith({ jobs: [], activeId: null });
  });

  it('stops delivering changes after unsubscribe', () => {
    const callback = vi.fn();
    const unsubscribe = onSavedJobsChanged(callback);

    unsubscribe();
    emitStorageChange({ [STORAGE_KEY]: { newValue: { jobs: [], activeId: null } } }, 'local');

    expect(callback).not.toHaveBeenCalled();
    expect(chrome.storage.onChanged.removeListener).toHaveBeenCalledOnce();
  });
});

describe('getActiveJob', () => {
  it('returns the job matching activeId', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'b' });
    expect((await getActiveJob())?.id).toBe('b');
  });

  it('returns null when no job is active', async () => {
    seed({ jobs: [job({ id: 'a' })], activeId: null });
    expect(await getActiveJob()).toBeNull();
  });

  it('returns null when activeId points at a job that is gone', async () => {
    seed({ jobs: [job({ id: 'a' })], activeId: 'missing' });
    expect(await getActiveJob()).toBeNull();
  });
});

describe('setActiveJob', () => {
  it('switches the active job without touching the list', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });

    await setActiveJob('b');

    expect(persisted().activeId).toBe('b');
    expect(persisted().jobs.map((j) => j.id)).toEqual(['a', 'b']);
  });

  it('clears the active job without removing it', async () => {
    seed({ jobs: [job({ id: 'a' })], activeId: 'a' });

    await setActiveJob(null);

    expect(persisted().activeId).toBeNull();
    expect(persisted().jobs.map((j) => j.id)).toEqual(['a']);
  });
});

describe('deleteJob', () => {
  it('removes only the named job', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'b' });

    await deleteJob('a');

    expect(persisted().jobs.map((j) => j.id)).toEqual(['b']);
  });

  it('clears activeId when the active job is the one deleted', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });

    await deleteJob('a');

    // Otherwise activeId would dangle and AI tailoring would silently fall back.
    expect(persisted().activeId).toBeNull();
  });

  it('leaves activeId alone when a different job is deleted', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'b' });

    await deleteJob('a');

    expect(persisted().activeId).toBe('b');
  });

  it('is a no-op for an unknown id', async () => {
    seed({ jobs: [job({ id: 'a' })], activeId: 'a' });

    await deleteJob('nope');

    expect(persisted().jobs.map((j) => j.id)).toEqual(['a']);
    expect(persisted().activeId).toBe('a');
  });
});

describe('concurrent saved-job mutations', () => {
  it('does not resurrect a job when two deletes overlap', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });

    await Promise.all([deleteJob('a'), deleteJob('b')]);

    expect(persisted()).toEqual({ jobs: [], activeId: null });
  });

  it('keeps a deletion when an activation overlaps it', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });

    await Promise.all([deleteJob('a'), setActiveJob('b')]);

    expect(persisted().jobs.map((saved) => saved.id)).toEqual(['b']);
    expect(persisted().activeId).toBe('b');
  });

  it('keeps both concurrent additions in call order', async () => {
    const [first, second] = await Promise.all([
      addJob({ ...partial(), url: 'https://a' }),
      addJob({ ...partial(), url: 'https://b' }),
    ]);

    expect(persisted().jobs.map((saved) => saved.url)).toEqual(['https://b', 'https://a']);
    expect(persisted().activeId).toBe(second.activeId);
    expect(persisted().jobs[1].id).toBe(first.activeId);
  });

  it('does not lose a deletion when a save overlaps it', async () => {
    seed({ jobs: [job({ id: 'a', url: 'https://a' })], activeId: 'a' });

    await Promise.all([deleteJob('a'), addJob(partial())]);

    expect(persisted().jobs).toHaveLength(1);
    expect(persisted().jobs[0].url).toBe('https://x');
    expect(persisted().activeId).toBe(persisted().jobs[0].id);
  });

  it('rejects a failed mutation without blocking the next one', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('storage full'));

    const results = await Promise.allSettled([deleteJob('a'), deleteJob('b')]);

    expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('storage full') });
    expect(results[1]).toEqual({ status: 'fulfilled', value: undefined });
    expect(persisted().jobs.map((saved) => saved.id)).toEqual(['a']);
    expect(persisted().activeId).toBe('a');
  });

  it('does not start the next read until the previous write completes', async () => {
    seed({ jobs: [job({ id: 'a' }), job({ id: 'b' })], activeId: 'a' });
    let releaseWrite!: () => void;
    let started!: () => void;
    const writeStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.mocked(chrome.storage.local.set).mockImplementationOnce(async (items) => {
      started();
      await new Promise<void>((resolve) => { releaseWrite = resolve; });
      Object.assign(store, items);
    });
    const first = deleteJob('a');
    const second = deleteJob('b');
    await writeStarted;
    try {
      expect(chrome.storage.local.get).toHaveBeenCalledTimes(1);
    } finally {
      releaseWrite();
      await Promise.all([first, second]);
    }
    expect(persisted()).toEqual({ jobs: [], activeId: null });
  });
});


describe('addJob — truthful save outcome (#360)', () => {
  it.each([0, MAX_TEXT, MAX_TEXT + 1])('reports actual trimming for a new %i-character posting', async (length) => {
    const result = await addJob(partial('a'.repeat(length)));

    expect(result.keptExistingText).toBe(false);
    expect(result.truncated).toBe(length > MAX_TEXT);
    expect(persisted().jobs[0].text).toBe('a'.repeat(Math.min(length, MAX_TEXT)));
    // Outcome flags describe this write, not the persisted storage schema.
    expect(persisted()).not.toHaveProperty('truncated');
    expect(persisted()).not.toHaveProperty('keptExistingText');
  });

  it.each([
    { kind: 'short', capture: 'short fresh capture' },
    { kind: 'long', capture: 'b'.repeat(MAX_TEXT + 1) },
  ])('reports retained text instead of a trim on a $kind re-save', async ({ capture }) => {
    seed({ jobs: [job({ text: 'original posting' })], activeId: null });

    const result = await addJob(partial(capture));
    const notice = saveJobNotice({ ...result, evicted: result.evicted.length > 0 });

    expect(result).toMatchObject({ keptExistingText: true, truncated: false });
    expect(persisted().jobs[0].text).toBe('original posting');
    expect(notice).toContain('kept the posting text from the first save');
    expect(notice).not.toContain('trimmed');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('does not call retained legacy text a new trim', async () => {
    const original = 'a'.repeat(MAX_TEXT + 1);
    seed({ jobs: [job({ text: original })], activeId: null });

    const result = await addJob(partial('short replacement'));

    expect(result).toMatchObject({ keptExistingText: true, truncated: false });
    expect(persisted().jobs[0].text).toBe(original);
  });

  it('reports both the actual trim and eviction for a new long capture', async () => {
    seed({
      jobs: Array.from({ length: MAX_JOBS }, (_, i) => job({ id: `old-${i}`, url: `https://old/${i}` })),
      activeId: null,
    });

    const result = await addJob(partial('a'.repeat(MAX_TEXT + 1)));
    const notice = saveJobNotice({ ...result, evicted: result.evicted.length > 0 });

    expect(result).toMatchObject({ keptExistingText: false, truncated: true });
    expect(result.evicted.map((saved) => saved.id)).toEqual([`old-${MAX_JOBS - 1}`]);
    expect(notice).toContain('trimmed');
    expect(notice).toContain('oldest');
  });

  it('reports retained text and eviction when healing an oversized stored list', async () => {
    seed({
      jobs: [job(), ...Array.from({ length: MAX_JOBS }, (_, i) => job({ id: `old-${i}`, url: `https://old/${i}` }))],
      activeId: null,
    });

    const result = await addJob(partial('a'.repeat(MAX_TEXT + 1)));
    const notice = saveJobNotice({ ...result, evicted: result.evicted.length > 0 });

    expect(result).toMatchObject({ keptExistingText: true, truncated: false });
    expect(result.evicted.map((saved) => saved.id)).toEqual([`old-${MAX_JOBS - 1}`]);
    expect(notice).toContain('kept the posting text');
    expect(notice).toContain('oldest');
    expect(notice).not.toContain('trimmed');
  });

  it('rejects a failed save without returning a success outcome or poisoning the next save', async () => {
    const original = { jobs: [job()], activeId: null };
    seed(original);
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('storage full'));

    await expect(addJob(partial('discarded capture'))).rejects.toThrow('storage full');
    expect(persisted()).toEqual(original);
    const result = await addJob({ ...partial('new posting'), url: 'https://new' });
    expect(result).toMatchObject({ keptExistingText: false, truncated: false });
    expect(persisted().jobs[0].text).toBe('new posting');
  });
});
