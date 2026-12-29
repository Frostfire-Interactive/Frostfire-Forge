import { clusterStore } from "./index";

/** A small state all nodes of a realm share: held in this process, or in the shared store when the realm has more nodes. `change` runs alone, on any node. */
export interface Kept<S> { read(): Promise<S>; change<T>(work: (state: S) => Promise<T>): Promise<T>; /** For tests: back to how it begins. */ clear(): void }

const LOCK_MS = 15_000, LOCK_RETRY_MS = 25;

export function sharedState<S extends object>(name: string, empty: () => S): Kept<S> {
    const key = `${name}:state`, lock = `${name}:lock`;
    let memory = empty(), chain: Promise<unknown> = Promise.resolve();
    const read = async (): Promise<S> => {
        const store = clusterStore();
        if (!store) return memory;
        const raw = await store.get(key);
        try { return raw ? { ...empty(), ...JSON.parse(raw) } : empty(); } catch { return empty(); }
    };
    return {
        read,
        clear: () => { memory = empty(); },
        change(work) {
            const run = async () => {
                const store = clusterStore();
                if (!store) return work(memory);
                const token = crypto.randomUUID();
                while (!(await store.setIfAbsent(lock, token, LOCK_MS))) await Bun.sleep(LOCK_RETRY_MS);
                try {
                    const state = await read(), before = JSON.stringify(state), result = await work(state), after = JSON.stringify(state);
                    if (after !== before) await store.set(key, after);
                    return result;
                } finally {
                    if ((await store.get(lock).catch(() => null)) === token) await store.del(lock).catch(() => {});
                }
            };
            const mine = chain.then(run, run);
            chain = mine.catch(() => {});
            return mine;
        },
    };
}
