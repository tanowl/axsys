import React from 'react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          padding: 32, background: 'var(--rose-light)', border: '1px solid var(--rose)',
          borderRadius: 12, margin: 20
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <i className="ti ti-alert-triangle" style={{ color: 'var(--rose)', fontSize: 20 }}/>
            <span style={{ fontWeight: 600, fontSize:14, color: 'var(--rose)' }}>
              Something went wrong on this screen
            </span>
          </div>
          <div style={{ fontSize:13.5, color: 'var(--slate-600)', marginBottom: 16, fontFamily: 'DM Mono', background: '#fff', padding: 12, borderRadius: 6 }}>
            {this.state.error?.message || 'Unknown error'}
          </div>
          <button
            className="primary"
            onClick={() => this.setState({ hasError: false, error: null })}
          >
            <i className="ti ti-refresh" style={{ marginRight: 6 }}/>Try Again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
