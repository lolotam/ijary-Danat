/** يحدد دفعات SC-005 الاصطناعية نفسها لشقّي SQL والمعالج دون نقل بيانات بينهما. */
export const paymentEventBatch = Array.from({ length: 1_000 }, (_, index) => ({
  paymentId: `5c005000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  undo: index % 10 === 0,
  retry: index % 10 === 1,
}));
