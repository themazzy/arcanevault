// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DropdownMenu, DropdownTrigger, Modal, Select } from './UI'

function trigger({ open, toggle }) {
  return <button aria-expanded={open} onClick={toggle}>Sort cards</button>
}

const options = [
  { id: 'name', label: 'Name' },
  { id: 'price', label: 'Price', disabled: true },
  { id: 'set', label: 'Set' },
]

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('shared dropdowns', () => {
  it('keeps the active value in the trigger name and checks the same row in a portal', () => {
    const change = vi.fn()
    render(<DropdownMenu portal title="Sort" options={options} value="set" onChange={change}
      trigger={({ open, toggle }) => <DropdownTrigger open={open} toggle={toggle} label="Sort" value="Set" />} />)
    const button = screen.getByRole('button', { name: 'Sort: Set' })
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: 'Set', pressed: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Name' }))
    expect(change).toHaveBeenCalledWith('name')
    expect(document.activeElement).toBe(button)
  })

  it('reveals the selected row when a resize leaves it below the fold', () => {
    const observers = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { this.callback = callback }
      observe(element) { observers.push({ element, callback: this.callback }) }
      disconnect() {}
    })
    render(
      <DropdownMenu title="Sort" trigger={trigger} value="set"
        options={[['name', 'Name'], ['price', 'Price'], ['set', 'Set']]} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sort cards' }))
    const list = screen.getByRole('group', { name: 'Sort' })
    const selected = within(list).getByRole('button', { pressed: true })
    Object.defineProperty(list, 'clientHeight', { value: 88 })
    Object.defineProperties(selected, { offsetTop: { value: 92 }, offsetHeight: { value: 44 } })
    observers.find(o => o.element === list).callback()
    expect(list.scrollTop).toBeGreaterThanOrEqual(48)
    expect(list.scrollTop).toBeLessThanOrEqual(92)
  })

  it('filters grouped select options and preserves the original value and event shape', () => {
    const change = vi.fn()
    render(
      <Select title="Binder" value={1} onChange={change} searchable>
        <optgroup label="Binders">
          <option value={1}>Blue binder</option>
          <option value={2}>Green binder</option>
        </optgroup>
        <option value="new">Create new</option>
      </Select>,
    )
    const button = screen.getByRole('button', { name: 'Blue binder' })
    fireEvent.click(button)
    const list = within(screen.getByRole('group', { name: 'Binder' }))
    const input = screen.getByRole('textbox', { name: 'Filter Binder' })
    expect(document.activeElement).toBe(input)
    expect(list.getAllByRole('button')[0].textContent).toBe('Create new')
    expect(list.getByRole('button', { pressed: true }).textContent).toBe('Blue binder')
    fireEvent.change(input, { target: { value: 'absent' } })
    expect(list.getByText('No matches')).toBeTruthy()
    fireEvent.change(input, { target: { value: ' GREEN ' } })
    expect(list.queryByText('Binders')).toBeNull()
    fireEvent.click(list.getByRole('button', { name: 'Green binder' }))
    expect(change).toHaveBeenCalledWith({ target: { value: 2 }, currentTarget: { value: 2 } })
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('skips disabled rows and dismisses a portaled menu before the surrounding dialog', () => {
    const dismiss = vi.fn()
    render(
      <Modal onClose={dismiss} autoHeight={false}>
        <DropdownMenu title="Sort" trigger={trigger} options={options} value="name" />
      </Modal>,
    )
    const button = screen.getByRole('button', { name: 'Sort cards' })
    fireEvent.click(button)
    const list = screen.getByRole('group', { name: 'Sort' })
    expect(screen.getByRole('dialog').contains(list)).toBe(false)
    expect(document.activeElement.contains(list)).toBe(true)
    expect(document.activeElement.tabIndex).toBe(-1)
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' })
    expect(document.activeElement.textContent).toBe('Name')
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' })
    expect(document.activeElement.textContent).toBe('Set')
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(dismiss).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('flips a searchable tablet dropdown above the keyboard and shows its empty state', () => {
    const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 800)
    vi.stubGlobal('innerWidth', 1024)
    render(
      <DropdownMenu title="Binder" trigger={trigger} options={[]} searchable portal
        emptyLabel="No binders yet" />
    )
    const button = screen.getByRole('button', { name: 'Sort cards' })
    vi.spyOn(button.parentElement, 'getBoundingClientRect').mockReturnValue({
      top: 320, bottom: 364, left: 80, right: 280, width: 200,
    })
    fireEvent.click(button)
    const input = screen.getByRole('textbox')
    const panel = input.closest('[tabindex="-1"]')
    expect(screen.getByText('No binders yet')).toBeTruthy()
    expect(panel.style.top).toBe('370px')
    viewport.height = 440
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(panel.style.bottom).toBe('486px')
    expect(document.activeElement).toBe(input)
  })

  it('switches an open list to a phone sheet and back without losing the search', () => {
    vi.stubGlobal('innerWidth', 1024)
    render(<DropdownMenu title="Sort" trigger={trigger} options={options} searchable portal />)
    const button = screen.getByRole('button', { name: 'Sort cards' })
    fireEvent.click(button)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Set' } })
    vi.stubGlobal('innerWidth', 390)
    fireEvent.resize(window)
    const sheet = screen.getByRole('dialog', { name: 'Sort' })
    expect(sheet.contains(input)).toBe(true)
    expect(sheet.getAttribute('aria-modal')).toBe('true')
    vi.stubGlobal('innerWidth', 768)
    fireEvent.resize(window)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('textbox').value).toBe('Set')
    fireEvent.mouseDown(document.body)
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps touch actions usable above a phone keyboard and retains custom dismissal', () => {
    const viewport = Object.assign(new EventTarget(), { height: 320, offsetTop: 10, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 800)
    render(
      <DropdownMenu title="Actions" trigger={trigger} forceSheet>
        {({ close }) => <button onClick={close}>Copy deck</button>}
      </DropdownMenu>,
    )
    const button = screen.getByRole('button', { name: 'Sort cards' })
    fireEvent.click(button)
    const sheet = screen.getByRole('dialog', { name: 'Actions' })
    expect(sheet.style.bottom).toBe('470px')
    expect(sheet.style.maxHeight).toBe('308px')
    viewport.height = 800
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(sheet.style.bottom).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Copy deck' }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })
})
