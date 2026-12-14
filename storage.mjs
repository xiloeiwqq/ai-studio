import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

export async function publishFile(source, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (attempt === 7 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}
