import { Component, type ReactNode } from "react";
import { ErrorScreen } from "./ErrorScreen";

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
        <ErrorScreen error={this.state.error} onDismiss={() => this.setState({ error: null })} />
      );
    }
    return this.props.children;
  }
}
