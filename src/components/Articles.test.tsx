import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '../i18n'
import Articles from './Articles'

function renderArticles() {
  window.localStorage.setItem('rosa:lang', 'fa')

  return render(
    <MemoryRouter>
      <I18nProvider>
        <Articles />
      </I18nProvider>
    </MemoryRouter>,
  )
}

describe('Homepage articles', () => {
  it('shows one article on mobile and reveals the next two when requested', () => {
    const { container } = renderArticles()
    const cards = Array.from(container.querySelectorAll('#rosa-home-articles > a'))

    expect(cards).toHaveLength(3)
    expect(cards[0]).toHaveClass('block')
    expect(cards[1]).toHaveClass('hidden', 'md:block')
    expect(cards[2]).toHaveClass('hidden', 'md:block')

    fireEvent.click(screen.getByRole('button', { name: 'مشاهده مقالات بیشتر' }))

    expect(cards[1]).toHaveClass('block')
    expect(cards[2]).toHaveClass('block')
    expect(screen.queryByRole('button', { name: 'مشاهده مقالات بیشتر' })).not.toBeInTheDocument()
  })
})
