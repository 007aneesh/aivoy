import { ask } from './ask';
import { Icon } from './icons';

export function Launcher({
  name,
  avatarUrl,
  onClick,
  position,
}: {
  name: string;
  avatarUrl?: string;
  onClick: () => void;
  position: 'bottom-right' | 'bottom-left';
}) {
  return (
    <button
      type="button"
      className={`aivoy-launcher aivoy-launcher--${position}`}
      onClick={onClick}
      aria-label={`Open ${name}`}
    >
      {avatarUrl ? (
        <img src={avatarUrl} alt="" className="aivoy-launcher__avatar" />
      ) : (
        <span className="aivoy-launcher__sparkle" aria-hidden>
          <Icon name="chat" size={18} />
        </span>
      )}
      <span className="aivoy-launcher__label">{ask(name)}</span>
    </button>
  );
}
