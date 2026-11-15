// Small text helpers shared by every layer.

export function clip(text, limit) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n… (truncated)` : value;
}
