'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Field, Input, Select, Textarea } from '@/components/ui';
import { addWebsite, saveText, uploadDocument } from '../actions';
import { useAction } from '../useAction';

/** Reloads the page's data while documents are being processed. */
export function AutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), 3_000);
    return () => clearInterval(timer);
  }, [active, router]);
  return null;
}

function Problem({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" style={{ color: '#b91c1c', fontSize: 12, margin: '0 0 12px', whiteSpace: 'pre-line' }}>
      {children}
    </p>
  ) : null;
}

export function UploadForm({ collectionId, accept, maxBytes }: { collectionId: string; accept: string; maxBytes: number }) {
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  /** One request per file, so one bad file does not lose the others. */
  async function upload(files: File[]) {
    const failed: string[] = [];
    for (const [i, file] of files.entries()) {
      setProgress(`Uploading ${i + 1} of ${files.length}…`);
      if (file.size > maxBytes) {
        failed.push(`"${file.name}" is larger than ${maxBytes / 1024 / 1024} MB.`);
        continue;
      }
      const fd = new FormData();
      fd.set('collectionId', collectionId);
      fd.set('file', file);
      try {
        const result = await uploadDocument(fd);
        if (!result.ok) failed.push(result.error);
      } catch {
        failed.push(`"${file.name}" could not be uploaded. Try again.`);
      }
    }
    setProgress(null);
    setProblems(failed);
    if (input.current) input.current.value = '';
  }

  return (
    <form
      style={{ padding: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        void upload([...(input.current?.files ?? [])]);
      }}
    >
      <Field label="Files">
        <input ref={input} type="file" multiple required accept={accept} />
      </Field>
      <Problem>{problems.join('\n')}</Problem>
      <Button type="submit" disabled={!!progress}>
        {progress ?? 'Upload'}
      </Button>
    </form>
  );
}

export function WebsiteForm({ collectionId, maxPages }: { collectionId: string; maxPages: number }) {
  const form = useRef<HTMLFormElement>(null);
  const { run, error, pending } = useAction(addWebsite, () => form.current?.reset());
  return (
    <form
      ref={form}
      style={{ padding: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        run(new FormData(e.currentTarget));
      }}
    >
      <input type="hidden" name="collectionId" value={collectionId} />
      <Field label="Address" hint="A page or a sitemap, for example https://example.com/docs or https://example.com/sitemap.xml.">
        <Input name="url" required maxLength={2000} placeholder="https://" />
      </Field>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Only these paths" hint="Optional. One per line, * matches anything: /docs or /*/help/*">
          <Textarea name="include" rows={3} />
        </Field>
        <Field label="Skip these paths" hint="Optional. One per line.">
          <Textarea name="exclude" rows={3} />
        </Field>
        <Field label="Most pages">
          <Input name="maxPages" type="number" required min={1} max={maxPages} defaultValue={100} />
        </Field>
        <Field label="Crawl again">
          <Select name="resyncHours" defaultValue="168">
            <option value="">Only when I ask</option>
            <option value="24">Every day</option>
            <option value="168">Every week</option>
            <option value="720">Every 30 days</option>
          </Select>
        </Field>
      </div>
      <Problem>{error}</Problem>
      <Button type="submit" disabled={pending}>
        {pending ? 'Adding…' : 'Add website'}
      </Button>
    </form>
  );
}

export function TextForm({ collectionId }: { collectionId: string }) {
  const form = useRef<HTMLFormElement>(null);
  const { run, error, pending } = useAction(saveText, () => form.current?.reset());
  return (
    <form
      ref={form}
      style={{ padding: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        run(new FormData(e.currentTarget));
      }}
    >
      <input type="hidden" name="collectionId" value={collectionId} />
      <Field label="Title">
        <Input name="title" required maxLength={200} placeholder="Do you ship abroad?" />
      </Field>
      <Field label="Text" hint="Markdown works.">
        <Textarea name="text" required rows={6} />
      </Field>
      <Problem>{error}</Problem>
      <Button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Save text'}
      </Button>
    </form>
  );
}
