/** Local span shape used by the dedicated NER worker (mirrors cli/local-ner.ts). */
export interface LocalNerSpan {
  text: string;
  type: string;
  start: number;
  end: number;
  confidence?: number;
}
