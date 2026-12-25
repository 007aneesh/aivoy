'use client';

import { useState } from 'react';
import { Button, Field, Input, Select } from '@/components/ui';
import { createCollection } from './actions';
import { useAction } from './useAction';

export function CollectionForm({ credentials }: { credentials: { id: string; label: string; model: string }[] }) {
  const [model, setModel] = useState(credentials[0]!.model);
  const { run, error, pending } = useAction(createCollection);
  return (
    <form
      style={{ padding: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        run(new FormData(e.currentTarget));
      }}
    >
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label="Name">
          <Input name="name" required maxLength={80} placeholder="Help center" />
        </Field>
        <Field label="Description" hint="Optional.">
          <Input name="description" maxLength={400} />
        </Field>
        <Field label="Credential">
          <Select name="credentialId" onChange={(e) => setModel(credentials.find((c) => c.id === e.target.value)?.model ?? '')}>
            {credentials.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Embedding model" hint="Must return 1536 dimensions. aivoy checks this before creating the collection.">
          <Input name="embeddingModel" required maxLength={120} value={model} onChange={(e) => setModel(e.target.value)} />
        </Field>
      </div>
      {error && (
        <p role="alert" style={{ color: '#b91c1c', fontSize: 12, marginBottom: 12 }}>
          {error}
        </p>
      )}
      <Button type="submit" disabled={pending}>
        {pending ? 'Checking the model…' : 'Create collection'}
      </Button>
    </form>
  );
}
