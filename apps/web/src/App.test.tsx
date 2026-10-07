import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StatusBadge } from './components';

describe('StatusBadge', () => {
  it('renders the provided status', () => {
    render(<StatusBadge value="Verified" />);
    expect(screen.getByText('Verified')).toBeTruthy();
  });
});
