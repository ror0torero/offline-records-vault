export const emptyDevice = () => ({ cursor: 0, records: {}, pending: [] });

export function openDeviceStore(profile) {
  const ready = new Promise((resolve, reject) => {
    const request = indexedDB.open('records-vault', 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('devices')) database.createObjectStore('devices');
      const uploads = database.createObjectStore('uploads', { keyPath: ['profile', 'id'] });
      uploads.createIndex('profile', 'profile');
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });

  async function access(update) {
    const database = await ready;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('devices', update ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('devices');
      const request = store.get(profile);
      let state;
      request.onsuccess = () => {
        state = request.result ?? emptyDevice();
        if (update) {
          state = update(state);
          store.put(state, profile);
        }
      };
      transaction.oncomplete = () => resolve(state);
      transaction.onabort = () => reject(transaction.error ?? new Error('Local storage transaction aborted.'));
    });
  }

  async function uploadAccess(method, mutate) {
    const database = await ready;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('uploads', mutate ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('uploads');
      const request = store.index('profile').getAll(profile);
      let value;
      let failure;
      request.onsuccess = () => {
        try {
          value = method(store, request.result);
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Local upload storage was interrupted.'));
    });
  }

  const uploads = {
    list: () => uploadAccess((_, rows) => rows),
    add: (entry) => uploadAccess((store, rows) => {
      if (rows.length >= 20 || rows.reduce((total, row) => total + row.meta.size, entry.meta.size) > 32 * 1024 * 1024) {
        throw new Error('The local attachment queue is full. Sync some files before adding more.');
      }
      store.add({ ...entry, profile, id: entry.meta.id });
    }, true),
    remove: async (id) => {
      const database = await ready;
      return new Promise((resolve, reject) => {
        const transaction = database.transaction('uploads', 'readwrite');
        transaction.objectStore('uploads').delete([profile, id]);
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('Could not clear the synced attachment.'));
      });
    },
    markError: (id, error, errorCode) => uploadAccess((store, rows) => {
      const entry = rows.find((row) => row.id === id);
      if (entry) store.put({ ...entry, error, errorCode });
    }, true),
  };

  return { read: () => access(), update: (mutate) => access(mutate), uploads, close: async () => (await ready).close() };
}
