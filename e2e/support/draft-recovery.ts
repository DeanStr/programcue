import type { Page } from "@playwright/test";

// Let IndexedDB accept the put, then keep the transaction open until the
// test makes a second edit or receives the server acknowledgement.
export function holdNextDraftWrite(page: Page) {
  return page.evaluateHandle(() => {
    const state = { started: false, release: false };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const result = put.apply(this, args);
      if (this.name === "snapshots") {
        IDBObjectStore.prototype.put = put;
        state.started = true;
        const hold = () => {
          if (!state.release) this.get("hold").onsuccess = hold;
        };
        hold();
      }
      return result;
    };
    return state;
  });
}

export function failNextDraftOpen(page: Page) {
  return page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = () => {
      indexedDB.open = open;
      throw new Error("Draft storage unavailable");
    };
  });
}

export function countDraftCopies(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("program-cue-draft-recovery", 3);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const count = db
            .transaction("snapshots")
            .objectStore("snapshots")
            .count();
          count.onsuccess = () => resolve(count.result);
          count.onerror = () => reject(count.error);
          db.close();
        };
      }),
  );
}

export async function failNextDraftDelete(page: Page) {
  await page.evaluate(() => {
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      const result = remove.call(this, key);
      if (this.name === "snapshots") {
        IDBObjectStore.prototype.delete = remove;
        this.transaction.abort();
      }
      return result;
    };
  });
}

export function readStoredDrafts(page: Page) {
  return page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("program-cue-draft-recovery");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const read = db
            .transaction("snapshots")
            .objectStore("snapshots")
            .getAll();
          read.onsuccess = () => resolve(JSON.stringify(read.result));
          read.onerror = () => reject(read.error);
          db.close();
        };
      }),
  );
}

export function delayNextRecoveryOpen() {
  const open = indexedDB.open.bind(indexedDB);
  indexedDB.open = (name, version) => {
    if (name !== "program-cue-draft-recovery") return open(name, version);
    indexedDB.open = open;
    const delayed = new EventTarget() as IDBOpenDBRequest;
    window.addEventListener(
      "resume-recovery",
      () => {
        const request = open(name, version);
        request.onsuccess = () => {
          Object.assign(delayed, { result: request.result });
          delayed.dispatchEvent(new Event("success"));
        };
      },
      { once: true },
    );
    return delayed;
  };
}
