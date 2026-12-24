import { useTranslation } from "react-i18next";

/** What the error boundary shows. The English defaults stand in should
    translating be what failed. */
export function ErrorScreen({ error, onDismiss }: { error: Error; onDismiss: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center justify-center h-full gap-4 p-6 text-destructive">
      <p className="font-semibold text-base">
        {t("errors.boundary_title", "Something went wrong")}
      </p>
      <pre className="text-xs bg-muted rounded p-3 max-w-lg overflow-auto whitespace-pre-wrap">
        {error.message}
        {"\n\n"}
        {error.stack}
      </pre>
      <button
        onClick={onDismiss}
        className="px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm"
      >
        {t("errors.dismiss", "Dismiss")}
      </button>
    </div>
  );
}
