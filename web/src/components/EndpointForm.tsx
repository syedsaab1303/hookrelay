import { useState, type FormEvent } from 'react';
import type { EndpointWithBreaker } from '../api/types';
import { Button, Field, InlineError, inputClass } from './ui';

export interface EndpointInput {
  url: string;
  description: string | null;
  event_types: string[];
  rate_limit_per_sec: number;
  rate_limit_burst: number;
  timeout_ms: number;
}

/** Create and edit share one form. The API validates everything again (URL rules, SSRF, limits). */
export function EndpointForm({
  initial,
  submitLabel,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  initial?: EndpointWithBreaker;
  submitLabel: string;
  busy: boolean;
  error: unknown;
  onSubmit: (input: EndpointInput) => void;
  onCancel?: () => void;
}) {
  const [url, setUrl] = useState(initial?.url ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [types, setTypes] = useState((initial?.event_types ?? ['*']).join(', '));
  const [rate, setRate] = useState(String(initial?.rate_limit_per_sec ?? 10));
  const [burst, setBurst] = useState(String(initial?.rate_limit_burst ?? 20));
  const [timeout, setTimeoutMs] = useState(String(initial?.timeout_ms ?? 10_000));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const eventTypes = types
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    onSubmit({
      url: url.trim(),
      description: description.trim() || null,
      event_types: eventTypes.length > 0 ? eventTypes : ['*'],
      rate_limit_per_sec: Number(rate),
      rate_limit_burst: Number(burst),
      timeout_ms: Number(timeout),
    });
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="URL" hint="https only (http for dev hosts such as the mock receiver).">
          {(id) => (
            <input
              id={id}
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/webhooks"
              className={inputClass}
            />
          )}
        </Field>
        <Field label="Description">
          {(id) => (
            <input
              id={id}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <Field label="Event types" hint="Comma separated, * for every type.">
          {(id) => (
            <input
              id={id}
              value={types}
              onChange={(e) => setTypes(e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Rate / s">
            {(id) => (
              <input
                id={id}
                type="number"
                min={1}
                max={1000}
                value={rate}
                onChange={(e) => setRate(e.target.value)}
                className={inputClass}
              />
            )}
          </Field>
          <Field label="Burst">
            {(id) => (
              <input
                id={id}
                type="number"
                min={1}
                max={5000}
                value={burst}
                onChange={(e) => setBurst(e.target.value)}
                className={inputClass}
              />
            )}
          </Field>
          <Field label="Timeout ms">
            {(id) => (
              <input
                id={id}
                type="number"
                min={1000}
                max={30000}
                step={500}
                value={timeout}
                onChange={(e) => setTimeoutMs(e.target.value)}
                className={inputClass}
              />
            )}
          </Field>
        </div>
      </div>
      <InlineError error={error} />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Saving…' : submitLabel}
        </Button>
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}
