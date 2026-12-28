/** Plain survey fields shared by chat providers and the question card. */
export type QuestionOption = { label: string; description?: string };

export type QuestionSpec = {
  id?: string;
  question: string;
  header?: string;
  options?: QuestionOption[];
  multi_select?: boolean;
  /** A closed set of choices may explicitly disallow write-ins. */
  allowCustom?: boolean;
};
