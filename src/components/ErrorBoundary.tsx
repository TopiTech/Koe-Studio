import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message:
        error instanceof Error && error.message
          ? error.message
          : '予期しない画面エラーが発生しました。',
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('UI ErrorBoundary caught an error:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            background: 'var(--bg-canvas)',
            color: 'var(--ink-primary)',
          }}
        >
          <div
            style={{
              maxWidth: 480,
              width: '100%',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-strong)',
              borderRadius: 'var(--radius-md)',
              padding: 20,
            }}
          >
            <h1 style={{ margin: '0 0 8px', fontSize: 16 }}>画面の表示中にエラーが発生しました</h1>
            <p
              role="alert"
              style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--ink-secondary)' }}
            >
              {this.state.message}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              ページを再読み込み
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
