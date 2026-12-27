'use client';

import { useEffect, useState } from 'react';

/** A moment in the reader's own time zone and format. The server knows neither, so it sends UTC and the browser replaces it. */
export function LocalTime({ at, dateOnly = false }: { at: Date | string; dateOnly?: boolean }) {
  const iso = new Date(at).toISOString();
  const [text, setText] = useState(dateOnly ? iso.slice(0, 10) : `${iso.slice(0, 16).replace('T', ' ')} UTC`);
  useEffect(() => {
    setText(new Date(iso).toLocaleString(undefined, dateOnly ? { dateStyle: 'medium' } : { dateStyle: 'medium', timeStyle: 'short' }));
  }, [iso, dateOnly]);
  return <time dateTime={iso}>{text}</time>;
}
