/**
 * Shared tagged error vocabulary (WG-004). Fields are safe to log: identifiers and reasons only,
 * never payloads, secrets or response bodies. HTTP/framework mapping happens in the API adapter.
 */
import { Data } from "effect"

export class SourceNotFound extends Data.TaggedError("SourceNotFound")<{ readonly publicId: string }> {}

export class Unauthorized extends Data.TaggedError("Unauthorized")<{ readonly reason: string }> {}

export type InvalidSignatureReason =
	| "missing_headers"
	| "malformed_headers"
	| "timestamp_too_old"
	| "timestamp_too_new"
	| "no_matching_signature"

export class InvalidSignature extends Data.TaggedError("InvalidSignature")<{ readonly reason: InvalidSignatureReason }> {}

export class UnsupportedSchema extends Data.TaggedError("UnsupportedSchema")<{
	readonly provider: string
	readonly providerEventType: string | undefined
}> {}

export class PayloadTooLarge extends Data.TaggedError("PayloadTooLarge")<{ readonly limitBytes: number }> {}

export class OwnershipConflict extends Data.TaggedError("OwnershipConflict")<{ readonly reason: string }> {}

export class UnresolvedOwner extends Data.TaggedError("UnresolvedOwner")<{ readonly reason: string }> {}

export class DatabaseUnavailable extends Data.TaggedError("DatabaseUnavailable")<{ readonly operation: string }> {}

export class QueueUnavailable extends Data.TaggedError("QueueUnavailable")<{ readonly operation: string }> {}

/** The secret could not be loaded (configuration/availability), distinct from a bad signature. */
export class SecretUnavailable extends Data.TaggedError("SecretUnavailable")<{ readonly secretRef: string }> {}

/** Payload storage (database or encrypted file store) could not persist or read bytes. Never acknowledge on this. */
export class StorageUnavailable extends Data.TaggedError("StorageUnavailable")<{ readonly operation: string }> {}

/** Stored payload failed authentication/decryption or digest checks: quarantine, never deliver. */
export class PayloadIntegrityError extends Data.TaggedError("PayloadIntegrityError")<{ readonly ref: string }> {}

export class DestinationRejected extends Data.TaggedError("DestinationRejected")<{ readonly status: number }> {}

export class TransportFailure extends Data.TaggedError("TransportFailure")<{ readonly reason: string }> {}

export type GatewayError =
	| SourceNotFound
	| Unauthorized
	| InvalidSignature
	| UnsupportedSchema
	| PayloadTooLarge
	| OwnershipConflict
	| UnresolvedOwner
	| DatabaseUnavailable
	| QueueUnavailable
	| SecretUnavailable
	| StorageUnavailable
	| PayloadIntegrityError
	| DestinationRejected
	| TransportFailure
