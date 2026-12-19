import { beforeEach, describe, expect, it } from 'vitest'
import { useUiStore } from './uiStore'

describe('uiStore', () => {
  beforeEach(() => {
    useUiStore.setState({ mobileMenuOpen: false, searchQuery: '' })
  })

  it('starts with the mobile menu closed', () => {
    expect(useUiStore.getState().mobileMenuOpen).toBe(false)
  })

  it('opens the mobile menu', () => {
    useUiStore.getState().setMobileMenuOpen(true)
    expect(useUiStore.getState().mobileMenuOpen).toBe(true)
  })

  it('closes the mobile menu', () => {
    useUiStore.getState().setMobileMenuOpen(true)
    useUiStore.getState().setMobileMenuOpen(false)
    expect(useUiStore.getState().mobileMenuOpen).toBe(false)
  })

  it('toggles the mobile menu', () => {
    useUiStore.getState().toggleMobileMenu()
    expect(useUiStore.getState().mobileMenuOpen).toBe(true)
    useUiStore.getState().toggleMobileMenu()
    expect(useUiStore.getState().mobileMenuOpen).toBe(false)
  })

  it('stores the search query', () => {
    useUiStore.getState().setSearchQuery('serum')
    expect(useUiStore.getState().searchQuery).toBe('serum')
  })
})
