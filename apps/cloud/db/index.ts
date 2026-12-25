import type { Db } from '@aivoy/db';
import { schema } from '@aivoy/db';
import { getContainer } from '@/lib/container';

/**
 * Drizzle client for the console. A thin proxy over the container's client,
 * so importing this module opens no connection and reads no env.
 */
export const db: Db = new Proxy({} as Db, {
  get(_target, prop) {
    const real = getContainer().db;
    const value = Reflect.get(real, prop, real);
    return typeof value === 'function' ? value.bind(real) : value;
  },
});

export { schema };
