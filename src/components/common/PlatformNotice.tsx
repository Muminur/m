/**
 * The one notice a page shows for something this build cannot do. The controls
 * it rules out point at it by `id` with aria-describedby.
 */
export function PlatformNotice({ id, reason }: { id: string; reason: string }) {
  return (
    <p
      id={id}
      role="status"
      className="rounded-md border border-border bg-accent/50 px-3 py-2 text-sm text-foreground"
    >
      {reason}
    </p>
  );
}
