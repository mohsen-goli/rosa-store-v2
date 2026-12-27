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
  it('preloads the first hero image only when the homepage hero is mounted', () => {
    renderHero()

    const preload = document.head.querySelector(
      'link[rel="preload"][as="image"][href="https://rilwptahhvipusiwfjks.supabase.co/storage/v1/object/public/banners/rosa-hero-beauty.webp"]',
    )

    expect(preload).toBeInTheDocument()
    expect(preload).toHaveAttribute('fetchpriority', 'high')
  })

  it('preserves the original responsive banner crop on mobile and desktop', () => {
    const { container } = renderHero()
    const image = screen.getByRole('img', { name: 'زیبایی، امضای توست.' })
    const frame = image.parentElement

    expect(frame).toHaveClass('aspect-[16/9]', 'sm:aspect-[16/7]', 'lg:aspect-[3/1]')
    expect(frame).not.toHaveClass('bg-[#d8c9bd]')
    expect(image).toHaveClass('absolute', 'inset-0', 'h-full', 'w-full', 'object-cover')
    expect(image).not.toHaveClass('object-contain')
    expect(container.querySelector('.hero-slide-fade')).toBe(image)
  })

  it('keeps the original crossfade behavior when changing slides', () => {
    const { container } = renderHero()

    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))

    const images = Array.from(container.querySelectorAll('img'))
    const activeImage = images.find((image) => image.classList.contains('hero-slide-fade'))

    expect(images).toHaveLength(2)
    expect(images.every((image) => image.classList.contains('object-cover'))).toBe(true)
    expect(images.every((image) => image.classList.contains('absolute'))).toBe(true)
    expect(activeImage?.getAttribute('alt')).toBeTruthy()
    expect(activeImage).not.toHaveAttribute('aria-hidden', 'true')
    expect(images.find((image) => image.getAttribute('aria-hidden') === 'true')).toHaveAttribute(
      'alt',
      '',
    )
  })
})
