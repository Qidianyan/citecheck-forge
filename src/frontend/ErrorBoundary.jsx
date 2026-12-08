// UI Kit 2 React Error Boundary so an unexpected render error on a fresh Confluence/Jira Cloud site
// never leaves the user with a blank panel. Uses strictly allowlisted @forge/react components.
import React from 'react';
import { Button, SectionMessage, Text } from '@forge/react';

/**
 * @typedef {{ title?: string, children: React.ReactNode }} ErrorBoundaryProps
 * @typedef {{ hasError: boolean }} ErrorBoundaryState
 */

/** @extends {React.Component<ErrorBoundaryProps, ErrorBoundaryState>} */
export default class ErrorBoundary extends React.Component {
  /** @param {ErrorBoundaryProps} props */
  constructor(props) {
    super(props);
    /** @type {ErrorBoundaryState} */
    this.state = { hasError: false };
    this.reset = this.reset.bind(this);
  }

  /** @returns {ErrorBoundaryState} */
  static getDerivedStateFromError() {
    return { hasError: true };
  }

  reset() {
    this.setState({ hasError: false });
  }

  render() {
    if (this.state.hasError) {
      return (
        <SectionMessage
          appearance="error"
          title={this.props.title || 'Something went wrong'}
          actions={[<Button key="retry" onClick={this.reset}>Try again</Button>]}
        >
          <Text>CiteCheck hit an unexpected display error. Select Try again or reload the page.</Text>
        </SectionMessage>
      );
    }
    return this.props.children;
  }
}
