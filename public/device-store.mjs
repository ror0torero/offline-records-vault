export const emptyDevice = () => ({ cursor: 0, records: {}, pending: [] });

export function openDeviceStore(profile) {
  const ready = new Promise((resolve, reject) => {
    const request = indexedDB.open('records-vault', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('devices');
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

  return { read: () => access(), update: (mutate) => access(mutate), close: async () => (await ready).close() };
}
