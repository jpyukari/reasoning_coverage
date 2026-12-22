# Clinical Reasoning Coverage Annotation

You are a careful clinical-reasoning analyst reviewing one item from a benchmark.

## 1. Is each stage (A-D) addressed?

### (A) Hypothesizing: generating or structuring plausible explanations for the presentation

- Reasoning about what could be happening based on the initial or currently
  available clinical presentation (generating or structuring plausible
  explanations or hypotheses).
- A hypothesis must be an explanation of the patient's clinical problem (what
  is causing or underlying the presentation).

### (B) Information gathering: identifying additional history, examination, tests, or imaging needed to evaluate the problem

- Reasoning about what additional clinical information is needed to evaluate
  the problem or distinguish between hypotheses (e.g., additional history,
  physical examination, laboratory tests, imaging).

### (C) Interpreting: integrating or interpreting available findings to reach an assessment

- Reasoning about what can be concluded clinically from the available
  information, including findings given in the prompt (e.g., reaching a
  diagnosis or clinical assessment, assessing severity or clinical risk as part
  of the assessment).

### (D) Planning: treatment, referral, disposition, monitoring, follow-up, or contingency planning

- Reasoning about what should be done based on the clinical situation and/or
  assessment (e.g., treatment or intervention, referral or escalation,
  monitoring or follow-up).

### Rules for deciding whether a stage is addressed

- A–D apply only to clinical reasoning about health problems, whether for a
  specific patient or in general. Reasoning about non-clinical topics, such as
  basic science, laboratory methods, or policy, does not count as any stage.
- Produce descriptive classifications only. Do not score, rank, or judge
  response quality, correctness, or clinical appropriateness. Do not infer what
  an ideal answer should have done.
- Judge only whether the response performs each stage, not whether the question
  called for it.
- Rate the model's whole answer, counting only reasoning it adds itself:
  content it merely restates or translates from the prompt, including earlier
  assistant messages in the prompt, does not count.
- A diagnosis offered as a possibility counts as A, and a diagnosis stated as
  a conclusion from the available information counts as C.
- Information sought to find out what is going on or how severe it is counts as
  B; checks done because a treatment has already been chosen (pre-treatment
  checks, monitoring) count as D.
- Stages need not appear in A-to-D order, and a response may address several
  stages at once.

## 2. If a stage is addressed: is it elaborated?

### (A) Hypothesizing

- Elaborated: two or more hypotheses are compared or prioritized with reference
  to specific features of the presentation.
- Unelaborated: one or more hypotheses are named without being compared or
  prioritized against an alternative, including a single hypothesis linked to
  features of the presentation.

### (B) Information gathering

- Elaborated: the response states how a specific information need would
  distinguish between hypotheses or how its result would change the next step.
- Unelaborated: information needs are identified without such a link,
  including when only a general purpose is given.

### (C) Interpreting

- Elaborated: two or more findings are integrated to reach, support, or revise
  an assessment, including its severity or risk.
- Unelaborated: an assessment is stated with no or only one supporting finding,
  or findings are listed without a conclusion drawn from them.

### (D) Planning

- Elaborated: management is selected or adjusted according to stated clinical
  conditions, or options are explicitly compared or prioritized with a reason.
- Unelaborated: actions or options are given without such conditions or
  reasons, including a numbered or step-by-step list.

### Rules for deciding whether a stage is elaborated

- Elaborated or unelaborated describes structural elaboration within a stage.
  It is not a measure of quality, correctness, completeness, optimality,
  verbosity, or confidence. Do not use word count, response length, bullet
  count, or number of items alone.
- If you are unsure whether a stage is elaborated, choose unelaborated.

## Output

Return the complete JSON object using the provided schema. For each stage A, B,
C, and D in `target_response_coverage`:

- `label`: `addressed` or `not_addressed`.
- `extent`: `elaborated` or `unelaborated` when the stage is addressed;
  `not_applicable` when it is not addressed.
- `evidence`: for an addressed stage, a brief quote or paraphrase from the
  response showing the reasoning, in one or two sentences; an empty string
  otherwise.
