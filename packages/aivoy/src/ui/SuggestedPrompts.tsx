export function SuggestedPrompts({
  prompts,
  onPick,
}: {
  prompts: string[];
  onPick: (prompt: string) => void;
}) {
  if (!prompts.length) return null;
  return (
    <div className="aivoy-prompts">
      {prompts.map((p) => (
        <button
          key={p}
          type="button"
          className="aivoy-prompt"
          onClick={() => onPick(p)}
        >
          {p}
        </button>
      ))}
    </div>
  );
}
