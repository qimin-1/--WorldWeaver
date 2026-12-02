/**
 * Public surface of @world-harness/nodes.
 */

export {
  issueEnrolmentToken,
  enrolNode,
  hashCredential,
  recordHeartbeat,
  markStaleNodesOffline,
  revokeNode,
  declaredCapabilities,
  resetEnrolments,
  type EnrolmentToken,
  type NodeIdentity,
  type EnrolNodeInput,
  type HeartbeatInput,
  type HeartbeatResult,
} from './enrolment.js';

export {
  acceptReconnect,
  nodeSyncState,
  type BufferedNodeEvent,
  type ReconnectInput,
  type ReconnectResult,
} from './reconnect.js';
