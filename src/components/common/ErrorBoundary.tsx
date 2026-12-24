import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** A shown error is cleared when this value changes, e.g. the route path. */
  resetKey?: string;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props, prevState: State) {
    // Only an error that was already on screen is cleared: one thrown by this
    // very update (arriving at a broken page) must still be shown.
    if (prevState.error && this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-col items-center justify-center h-full gap-4 p-6 text-destructive">
          <p className="font-semibold text-base">Something went wrong</p>
          <pre className="text-xs bg-muted rounded p-3 max-w-lg overflow-auto whitespace-pre-wrap">
            {this.state.error.message}
            {"\n\n"}
            {this.state.error.stack}
          </pre>
          <button
            onClick={() => this.setState({ error: null })}
            className="px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm"
          >
            Dismiss
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
