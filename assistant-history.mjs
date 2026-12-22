const STORE = 'sessions';
const MAX_SESSIONS = 30;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const encoder = new TextEncoder();

function measure(session) {
  let imageBytes = 0;
  const rounds = session.rounds.map(({ image, ...round }) => {
    imageBytes += image?.size ?? 0;
    return round;
  });
  const textBytes = encoder.encode(JSON.stringify({ ...session, rounds })).byteLength;
  return { textBytes, imageBytes };
}

function transact(db, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || new Error('Assistant history transaction aborted'));
    run(tx.objectStore(STORE), value => { result = value; });
  });
}

export function openAssistantHistory() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('anran-toolbox-assistant', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Assistant history is blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve({
        list: () => transact(db, 'readonly', (store, done) => {
          const read = store.getAll();
          read.onsuccess = () => done(read.result.map(({ id, revision, title, updatedAt }) => ({ id, revision, title, updatedAt })));
        }),
        get: id => transact(db, 'readonly', (store, done) => {
          const read = store.get(id);
          read.onsuccess = () => done(read.result);
        }),
        save: (session, expectedRevision) => {
          const rounds = session.rounds.map(({ reference, ...round }) => ({
            ...round, ...(reference ? { hadReference: true } : {}),
          }));
          const record = { ...session, rounds };
          const { textBytes, imageBytes } = measure(record);
          return transact(db, 'readwrite', (store, done) => {
            const read = store.getAll();
            read.onsuccess = () => {
              const records = read.result;
              if (records.find(record => record.id === session.id)?.revision !== expectedRevision) {
                done('conflict');
                return;
              }
              const other = records.filter(record => record.id !== session.id);
              const usage = other.reduce((sum, record) => ({
                text: sum.text + record.textBytes,
                images: sum.images + record.imageBytes,
              }), { text: textBytes, images: imageBytes });
              if (other.length >= MAX_SESSIONS || usage.text > MAX_TEXT_BYTES || usage.images > MAX_IMAGE_BYTES) {
                done('full');
                return;
              }
              // Images and text belong to the same record. Delete and overwrite both atomically.
              store.put({ ...record, textBytes, imageBytes });
              done('saved');
            };
          });
        },
        remove: (id, expectedRevision) => transact(db, 'readwrite', (store, done) => {
          const read = store.get(id);
          read.onsuccess = () => {
            if (read.result && read.result.revision !== expectedRevision) {
              done('conflict');
              return;
            }
            store.delete(id);
            done('removed');
          };
        }),
      });
    };
  });
}
