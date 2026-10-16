import { expect, test } from 'bun:test';
import { backendRetryDelayMs, errorStatus } from '../web/error-status.ts';
import { friendlyError } from '../web/src/api.ts';

// Exact shape the web worker returned for a Salesforce saved agent whose
// snapshot lacked its prompt template: the envelope embeds the raw compiler
// code PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS.
const COMPILATION_FAILED = 'COMPILATION_REJECTED: [{"code":"PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS","severity":"error","span":{"file":"/sf-auth/00Dg500000FHRCsEAP/c9eda02844e6/genAiPlannerBundles/Coral_Cloud_Employee_Agent/Coral_Cloud_Employee_Agent.genAiPlannerBundle","line":1,"column":1},"message":"PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS:Generate_Personalized_Schedule","originalExpression":null,"emittedExpression":null,"suggestedFix":"Supply the source-declared contract and explicit security metadata."}]';

test('diagnostic envelopes classify as 400, never 404', () => {
  expect(errorStatus(COMPILATION_FAILED)).toBe(400);
  expect(errorStatus('SOURCE_PARSE_REJECTED')).toBe(400);
});

test('genuine not-found codes still classify as 404', () => {
  expect(errorStatus('NOT_FOUND')).toBe(404);
  expect(errorStatus('SF_AGENT_NOT_FOUND')).toBe(404);
  expect(errorStatus('SESSION_NOT_FOUND')).toBe(404);
  expect(errorStatus('SOURCE_NOT_BUNDLED: foo')).toBe(404);
});

test('other classifications preserved', () => {
  expect(errorStatus('SESSION_EXPIRED')).toBe(410);
  expect(errorStatus('SESSION_BUSY')).toBe(409);
  expect(errorStatus('SESSION_REVISION_STALE')).toBe(409);
  expect(errorStatus('TENANT_REQUIRED')).toBe(400);
  expect(errorStatus('SF_AUTH_SELECTOR_INVALID')).toBe(400);
  expect(errorStatus('SOME_UNEXPECTED_BOOM')).toBe(500);
});

test('backendRetryDelayMs jitters around 250ms/1000ms bases within the 2s cap', () => {
  expect(backendRetryDelayMs(0, () => 0)).toBe(125);
  expect(backendRetryDelayMs(0, () => 0.999)).toBe(374);
  expect(backendRetryDelayMs(1, () => 0)).toBe(500);
  expect(backendRetryDelayMs(1, () => 0.999)).toBe(1499);
  expect(backendRetryDelayMs(9, () => 0.999)).toBeLessThanOrEqual(2000);
});

test('friendlyError explains compilation failures with the missing dependency', () => {
  const text = friendlyError(COMPILATION_FAILED);
  expect(text).toContain('PROMPT_TEMPLATE_NOT_FOUND_OR_AMBIGUOUS');
  expect(text).toContain('Generate_Personalized_Schedule');
  expect(text).toContain('Re-extract');
  expect(friendlyError('SOURCE_PARSE_REJECTED')).toContain('failed to compile');
});
