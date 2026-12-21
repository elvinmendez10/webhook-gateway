/** SecretStore references shared by the API and worker processes. Values never live in the database. */
export const SECRET_REFS = {
	/** "<keyId>:<base64 32 bytes>" payload encryption keys, current first (SECRET_PAYLOADS_ENCRYPTION_KEYS). */
	payloadKeys: "payloads/encryption-keys",
	/** base64 of ≥ 32 random bytes: HMAC key for send-intent correlation tokens (SECRET_GATEWAY_CORRELATION_KEY). */
	correlationKey: "gateway/correlation-key",
	/** Management listener bearer token(s) (SECRET_MANAGEMENT_API_TOKEN). */
	managementToken: "management/api-token",
} as const
