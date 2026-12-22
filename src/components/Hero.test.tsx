import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '../i18n'
import Hero from './Hero'

function renderHero() {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <Hero />
      </I18nProvider>
    </MemoryRouter>,
  )
}

describe('Hero banner image sizing', () => {
  it('uses the active image natural height instead of a fixed aspect-ratio frame', () => {
    const { container } = renderHero()
    const image = screen.getByRole('img', { name: 'زیبایی، امضای توست.' })
    const frame = image.parentElement

    expect(image).toHaveClass('h-auto', 'w-full', 'object-contain')
    expect(image).not.toHaveClass('absolute', 'object-cover')
    expect(frame?.className).not.toMatch(/aspect-/)
    expect(container.querySelector('.hero-slide-fade')).toBe(image)
  })

  it('keeps both outgoing and incoming slides uncropped during the transition', () => {
    const { container } = renderHero()

    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))

    const images = Array.from(container.querySelectorAll('img'))
    const activeImage = images.find((image) => image.classList.contains('hero-slide-fade'))
    const frame = activeImage?.parentElement

    expect(images).toHaveLength(2)
    expect(images.every((image) => !image.classList.contains('object-cover'))).toBe(true)
    expect(images.every((image) => image.classList.contains('object-contain'))).toBe(true)
    expect(activeImage?.getAttribute('alt')).toBeTruthy()
    expect(activeImage).not.toHaveAttribute('aria-hidden', 'true')
    expect(images.find((image) => image.getAttribute('aria-hidden') === 'true')).toHaveAttribute(
      'alt',
      '',
    )
    expect(frame?.className).not.toMatch(/aspect-/)
  })
})
