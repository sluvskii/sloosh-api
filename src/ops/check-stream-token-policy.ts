/**
 * Local operator attestation, NOT an HTTP endpoint and NOT a deploy/CI step.
 * Run inside the actual serving container, under the owner's administrative access:
 *   docker exec sloosh-api node --import tsx src/ops/check-stream-token-policy.ts
 * No provider credentials are accessed or printed. Do not copy its output to public CI logs.
 */
import { isLegacyStreamTokenDistributionDisabled } from "./stream-token-policy"

const disabled = isLegacyStreamTokenDistributionDisabled(process.env.DISABLE_CLIENT_STREAM_TOKENS)
console.log(disabled ? "LEGACY DISTRIBUTION DISABLED" : "LEGACY DISTRIBUTION NOT DISABLED")
process.exitCode = disabled ? 0 : 2
