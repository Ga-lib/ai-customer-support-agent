/** The few Firestore calls the store uses, kept in memory. */
export function fakeFirestore() {
  const docs = new Map();
  let lastTransaction = Promise.resolve();
  const snapshot = (key) => ({
    id: key.split("/")[1],
    exists: docs.has(key),
    data: () => docs.get(key),
  });
  return {
    size: () => docs.size,
    // One at a time, which has the same result as Firestore retrying transactions that collide.
    runTransaction: (run) => {
      const result = lastTransaction.then(() => run({ get: (ref) => ref.get(), set: (ref, value) => ref.set(value) }));
      lastTransaction = result.catch(() => {});
      return result;
    },
    collection: (name) => ({
      doc: (id) => ({
        get: async () => snapshot(`${name}/${id}`),
        set: async (value) => void docs.set(`${name}/${id}`, value),
        delete: async () => void docs.delete(`${name}/${id}`),
      }),
      where: (field, op, value) => ({
        limit: () => ({
          get: async () => ({
            docs: [...docs.keys()]
              .filter((k) => {
                if (!k.startsWith(`${name}/`)) return false;
                const found = field.split(".").reduce((part, key) => part?.[key], docs.get(k));
                return op === "in" ? value.includes(found) : found === value;
              })
              .map(snapshot),
          }),
        }),
      }),
    }),
  };
}
