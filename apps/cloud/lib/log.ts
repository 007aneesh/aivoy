import type { LogFields } from '@aivoy/observability';
import { getContainer } from './container';

export { newRequestId } from '@aivoy/observability';

/** Structured logger bound to the console container. Lines carry `service` and `role`. */
export const log = {
  debug: (msg: string, fields?: LogFields) => getContainer().logger.debug(msg, fields),
  info: (msg: string, fields?: LogFields) => getContainer().logger.info(msg, fields),
  warn: (msg: string, fields?: LogFields) => getContainer().logger.warn(msg, fields),
  error: (msg: string, fields?: LogFields) => getContainer().logger.error(msg, fields),
};
