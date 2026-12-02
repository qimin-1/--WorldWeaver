/**
 * Public surface of @world-harness/identity.
 */

export {
  DEFAULT_SCRYPT_PARAMS,
  PasswordHashError,
  assertPasswordPolicy,
  hashPassword,
  verifyPassword,
  verifyPasswordAgainstDummy,
  needsRehash,
  type ScryptParams,
} from './password.js';
