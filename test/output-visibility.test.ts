import { expect, test } from 'bun:test';
import { outputVisibleToAgent } from '../cli/action-output.ts';

// Live shape: SummarizeRecord.recordSummary ships with NO visibility
// markers; default-hidden starved the model (outputs:{}) and every
// summarize turn confabulated or declined. Unmarked-but-declared
// outputs must flow (native parity); explicit hides still win.
const summaryField = {
  title: 'Record Summary',
  description: 'The rich text summary generated for the specified record.',
  'lightning:type': 'lightning__richTextType',
  'lightning:isPII': false,
  'copilotAction:useHydratedPrompt': true,
};
const action = (outputs: Record<string, any>, sourceContract?: any) =>
  ({ outputs, ...(sourceContract ? { sourceContract } : {}) }) as any;

test('unmarked declared output is visible (recordSummary)', () => {
  expect(outputVisibleToAgent(action({ recordSummary: { ...summaryField } }), 'recordSummary')).toBe(true);
});

test('explicit isUsedByPlanner wins both ways', () => {
  expect(
    outputVisibleToAgent(action({ o: { ...summaryField, 'copilotAction:isUsedByPlanner': true } }), 'o'),
  ).toBe(true);
  expect(
    outputVisibleToAgent(action({ o: { ...summaryField, 'copilotAction:isUsedByPlanner': false } }), 'o'),
  ).toBe(false);
});

test('explicit filter_from_agent wins both ways', () => {
  const sc = (v: boolean) => ({ outputs: { o: { properties: { filter_from_agent: { value: v } } } } });
  expect(outputVisibleToAgent(action({ o: { ...summaryField } }, sc(true)), 'o')).toBe(false);
  expect(outputVisibleToAgent(action({ o: { ...summaryField } }, sc(false)), 'o')).toBe(true);
});

test('explicit visible flag wins both ways', () => {
  expect(outputVisibleToAgent(action({ o: { ...summaryField, visible: true } }), 'o')).toBe(true);
  expect(outputVisibleToAgent(action({ o: { ...summaryField, visible: false } }), 'o')).toBe(false);
});

test('undeclared output names stay hidden', () => {
  expect(outputVisibleToAgent(action({ o: { ...summaryField } }), 'nope')).toBe(false);
  expect(outputVisibleToAgent(action({}), 'o')).toBe(false);
});
