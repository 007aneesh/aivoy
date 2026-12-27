'use client';

import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type FormEvent, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';

export function Section({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section">
      <header>
        <div>
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {action}
      </header>
      <div className="section-body">{children}</div>
    </section>
  );
}

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
};

export function Button({ variant = 'primary', className = '', ...rest }: ButtonProps) {
  return <button {...rest} className={`btn btn-${variant === 'danger' ? 'danger-outline' : variant} ${className}`} />;
}

export function Input({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={`input ${className}`} />;
}

export function Textarea({ className = '', ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={`textarea ${className}`} />;
}

export function Select({ className = '', ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...rest} className={`select ${className}`} />;
}

/**
 * A form's `onSubmit`. React empties a form after its `action` ran, also when
 * the server refused it, so people would have to type everything again.
 */
export function keepInput(submit: (fd: FormData, form: HTMLFormElement) => void) {
  return (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submit(new FormData(e.currentTarget), e.currentTarget);
  };
}

/** What went wrong with a form, announced to screen readers. Renders nothing without a message. */
export function FormError({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" className="field-error" style={{ margin: '0 0 12px' }}>
      {children}
    </p>
  ) : null;
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label style={{ display: 'block', marginBottom: 12 }}>
      <span style={{ display: 'block', fontSize: 13, marginBottom: 4, fontWeight: 500 }}>
        {label}
      </span>
      {children}
      {hint && (
        <span
          style={{
            display: 'block',
            fontSize: 12,
            color: 'var(--muted)',
            marginTop: 4,
          }}
        >
          {hint}
        </span>
      )}
    </label>
  );
}

export function Row({ children, style }: { children: ReactNode; style?: React.CSSProperties }) {
  return (
    <div
      style={{
        padding: '12px 16px',
        borderBottom: '1px solid var(--border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        padding: '24px 16px',
        color: 'var(--muted)',
        textAlign: 'center',
        fontSize: 13,
      }}
    >
      {children}
    </div>
  );
}

export function Code({ children, block }: { children: string; block?: boolean }) {
  return (
    <code
      style={{
        fontFamily: 'var(--font-mono)',
        fontSize: 12,
        background: 'var(--bg-subtle)',
        color: 'var(--fg)',
        border: '1px solid var(--border)',
        padding: block ? 12 : '2px 6px',
        borderRadius: block ? 8 : 4,
        display: block ? 'block' : 'inline',
        whiteSpace: block ? 'pre-wrap' : 'nowrap',
        wordBreak: block ? 'break-all' : 'normal',
      }}
    >
      {children}
    </code>
  );
}

export function CopyButton({ text, label = 'Copy', variant = 'secondary' }: { text: string; label?: string; variant?: 'primary' | 'secondary' }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant={variant}
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        } catch {
          // ignore — clipboard may be blocked in some browsers / iframes
        }
      }}
    >
      {copied ? '✓ Copied' : label}
    </Button>
  );
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'good' | 'bad' }) {
  const kind = { neutral: '', good: 'pill-success', bad: 'pill-danger' }[tone];
  return <span className={`pill ${kind}`}>{children}</span>;
}
