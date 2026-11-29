/** The callable assertion used by shared Canvas client code. */
export default function assert(
  condition: unknown,
  message?: string | Error
): asserts condition {
  if (condition) return;
  if (message instanceof Error) throw message;
  const error = new Error(message ?? "Assertion failed");
  error.name = "AssertionError";
  throw error;
}
