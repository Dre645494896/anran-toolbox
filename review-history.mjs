const DB_NAME = 'anran-toolbox-review';
const SESSIONS = 'sessions';
const CONTROL = 'control';
const MAX_SESSIONS = 30;
const MAX_BYTES = 5 * 1024 * 1024;
const utf8 = new TextEncoder();

// Measure UTF-8 JSON payload size, not browser-specific IndexedDB overhead.
export function withinReviewHistoryLimits(records) {
  if (records.length > MAX_SESSIONS) return false;
  let total = 0;
  for (const record of records) {
    total += utf8.encode(JSON.stringify(record)).byteLength;
    if (total > MAX_BYTES) return false;
  }
  return true;
}

export function openReviewHistory() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = event => {
      if (event.oldVersion < 1) request.result.createObjectStore(SESSIONS, { keyPath: 'id' });
      if (event.oldVersion < 2) request.result.createObjectStore(CONTROL);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Review history is blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve({
        list: () => transact(db, false, (store, control, done) => {
          const generation = control.get('generation');
          const request = store.getAll();
          request.onsuccess = () => done({ records: request.result, generation: generation.result ?? 0 });
        }),
        save: (record, expectedRevision, generation) => transact(db, true, (store, control, done) => {
          const epoch = control.get('generation');
          const request = store.getAll();
          request.onsuccess = () => {
            const existing = request.result.find(item => item.id === record.id);
            if ((epoch.result ?? 0) !== generation || existing?.revision !== expectedRevision || (existing && !expectedRevision)) {
              done('conflict');
              return;
            }
            if (!withinReviewHistoryLimits([...request.result.filter(item => item.id !== record.id), record])) {
              done('full');
              return;
            }
            store.put(record);
            done('saved');
          };
        }),
        remove: id => transact(db, true, store => store.delete(id)),
        clear: () => transact(db, true, (store, control, done) => {
          const request = control.get('generation');
          request.onsuccess = () => {
            const generation = (request.result ?? 0) + 1;
            store.clear();
            control.put(generation, 'generation');
            done(generation);
          };
        }),
      });
    };
  });
}

function transact(db, writable, run) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([SESSIONS, CONTROL], writable ? 'readwrite' : 'readonly');
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error || new Error('Review history transaction aborted'));
    run(transaction.objectStore(SESSIONS), transaction.objectStore(CONTROL), value => { result = value; });
  });
}
