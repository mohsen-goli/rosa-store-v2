import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '../i18n'
import Footer from './Footer'

function renderFooter() {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <Footer />
      </I18nProvider>
    </MemoryRouter>,
  )
}

describe('Footer', () => {
  it('renders the main navigation links (Persian default)', () => {
    renderFooter()
    expect(screen.getByRole('link', { name: 'خانه' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'فروشگاه' })).toBeInTheDocument()
  })

  it('renders a rich set of links', () => {
    renderFooter()
    expect(screen.getAllByRole('link').length).toBeGreaterThan(5)
  })

  it('shows the brand name and the copyright line', () => {
    renderFooter()
    expect(screen.getAllByText(/رُزا بیوتی/).length).toBeGreaterThan(0)
    expect(screen.getByText(/©/)).toBeInTheDocument()
  })
})
