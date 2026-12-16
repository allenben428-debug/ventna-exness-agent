import React from 'react';
import type { FirestoreErrorInfo } from '../firestoreErrors.ts';

interface Props {
  children: React.ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
  details: string | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, message: '', details: null };
  }

  static getDerivedStateFromError(error: Error): State {
    let message = error.message || 'An unexpected application error occurred.';
    let details: string | null = null;
    try {
      const parsed = JSON.parse(error.message) as Partial<FirestoreErrorInfo>;
      if (parsed.operationType && parsed.error) {
        message = `Cloud database ${parsed.operationType} error on ${parsed.path || 'document'}: ${parsed.error}`;
        details = JSON.stringify(parsed, null, 2);
      }
    } catch {
      // standard non-JSON error
    }
    return { hasError: true, message, details };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#090D16] text-slate-100 flex items-center justify-center p-6">
          <div className="max-w-lg w-full bg-[#111827] border border-rose-500/40 rounded-lg p-6 flex flex-col gap-4">
            <h1 className="text-lg font-semibold text-rose-300">
              VENTNA EXNESS AGENT — Recovery Notice
            </h1>
            <p className="text-xs text-slate-300 leading-relaxed">{this.state.message}</p>
            {this.state.details && (
              <pre className="p-3 rounded bg-[#090D16] border border-slate-800 text-[11px] font-mono text-slate-400 overflow-x-auto max-h-48">
                {this.state.details}
              </pre>
            )}
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: '', details: null })}
                className="px-4 py-2 text-xs font-semibold rounded bg-amber-500 text-slate-950 hover:bg-amber-400"
              >
                Recover Interface
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-4 py-2 text-xs font-medium rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                Reload App
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
