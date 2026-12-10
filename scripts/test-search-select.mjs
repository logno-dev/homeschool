import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../app/components/SearchSelect.tsx', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true }
})

function harness(overrides = {}) {
  const states = []
  const effectDeps = []
  const pendingEffects = []
  let stateIndex, refIndex, effectIndex
  let validity = ''
  let scrolled = 0
  let changes = []
  const refs = [
    { current: { setCustomValidity: message => { validity = message } } },
    { current: { children: Array.from({ length: 10 }, () => ({ scrollIntoView: () => { scrolled++ } })) } }
  ]
  const props = {
    label: 'Child', value: '', required: true,
    options: [
      { value: 'child-1', label: 'Alessandra Valenzuela (Grade 6)' },
      { value: 'parent-1', label: 'José Smith (jose@example.com)' },
      { value: 'parent-2', label: 'José Smith (other@example.com)' }
    ],
    onChange: value => { changes.push(value); props.value = value },
    ...overrides
  }
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports,
    require: name => name === 'react' ? {
      useId: () => 'search-select',
      useRef: () => refs[refIndex++],
      useState: initial => {
        const index = stateIndex++
        if (!(index in states)) states[index] = initial
        return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      useEffect: (effect, deps) => {
        const index = effectIndex++
        if (!effectDeps[index] || deps.some((value, item) => !Object.is(value, effectDeps[index][item]))) pendingEffects.push(effect)
        effectDeps[index] = deps
      }
    } : require(name)
  })
  const Component = module.exports.default
  function render() {
    stateIndex = 0; refIndex = 0; effectIndex = 0
    const tree = Component(props)
    while (pendingEffects.length) pendingEffects.shift()()
    return tree
  }
  function findAll(node, predicate) {
    if (!node || typeof node !== 'object') return []
    return [
      ...(predicate(node) ? [node] : []),
      ...[node.props?.children].flat(Infinity).flatMap(child => findAll(child, predicate))
    ]
  }
  const input = tree => findAll(tree, node => node.type === 'input')[0]
  const options = tree => findAll(tree, node => node.props?.role === 'option')
  const type = query => {
    input(render()).props.onChange({ target: { value: query } })
    return render()
  }
  const key = key => {
    let prevented = false, stopped = false
    input(render()).props.onKeyDown({ key, preventDefault: () => { prevented = true }, stopPropagation: () => { stopped = true } })
    return { tree: render(), prevented, stopped }
  }
  render()
  return { props, render, input, options, type, key, findAll, changes, validity: () => validity, scrolled: () => scrolled }
}

const h = harness()
let tree = h.render()
assert.equal(h.input(tree).props.role, 'combobox')
assert.equal(h.input(tree).props['aria-required'], true)
assert.match(h.validity(), /Select child/)
h.input(tree).props.onFocus()
tree = h.render()
assert.equal(h.input(tree).props['aria-expanded'], true)
assert.equal(h.options(tree).length, 3)
assert.ok(h.scrolled() > 0)

tree = h.type('  VALENZUELA   aless  ')
assert.equal(h.options(tree).length, 1, 'Name tokens work in either order and ignore extra spaces')
h.options(tree)[0].props.onClick()
tree = h.render()
assert.equal(h.props.value, 'child-1', 'Selections commit IDs, not display labels')
assert.equal(h.input(tree).props.value, 'Alessandra Valenzuela (Grade 6)')
assert.equal(h.validity(), '')

tree = h.type('jose')
assert.equal(h.options(tree).length, 2, 'Accent-insensitive matching finds José')
tree = h.type('other@')
assert.equal(h.options(tree).length, 1, 'Email distinguishes people with identical names')
const entered = h.key('Enter')
assert.equal(entered.prevented, true, 'Enter selects without submitting the parent form')
assert.equal(h.props.value, 'parent-2')
tree = h.type('grade 6')
assert.equal(h.options(tree).length, 1)
const escaped = h.key('Escape')
assert.equal(escaped.prevented, true)
assert.equal(escaped.stopped, true, 'Escape closes the dropdown without closing the parent modal')
assert.equal(h.props.value, 'parent-2', 'Searching/Escape does not silently change the committed person')

tree = h.type('no matches exist')
assert.equal(h.options(tree).length, 0)
assert.equal(h.findAll(tree, node => node.props?.role === 'status')[0].props.children, 'No matching options.')
h.key('Enter')
assert.equal(h.props.value, 'parent-2')
h.input(h.render()).props.onBlur()
assert.equal(h.input(h.render()).props.value, 'José Smith (other@example.com)')

tree = h.render()
const clear = h.findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Clear child')[0]
assert.equal(clear.props.type, 'button', 'Clearing must never submit a form')
clear.props.onClick()
h.render()
assert.equal(h.props.value, '')
assert.match(h.validity(), /Select child/)

const keyboard = harness()
keyboard.key('ArrowUp')
assert.equal(keyboard.input(keyboard.render()).props['aria-activedescendant'], 'search-select-option-2')
keyboard.key('Home')
assert.equal(keyboard.input(keyboard.render()).props['aria-activedescendant'], 'search-select-option-0')
keyboard.key('End')
keyboard.key('ArrowUp')
keyboard.key('Enter')
assert.equal(keyboard.props.value, 'parent-1')

const changing = harness()
changing.input(changing.render()).props.onFocus()
changing.key('End')
changing.props.options = [{ value: 'only', label: 'Only remaining child' }]
changing.key('Enter')
assert.equal(changing.props.value, 'only', 'A shortened option list cannot leave keyboard focus beyond the last item')
changing.props.disabled = true
tree = changing.render()
assert.equal(changing.input(tree).props.disabled, true)
assert.equal(changing.input(tree).props['aria-expanded'], false)
assert.equal(changing.findAll(tree, node => node.type === 'button').length, 0)

const placeholder = harness({ options: [{ value: '', label: 'Use placeholder instead' }, { value: 'teacher', label: 'Teacher' }] })
assert.match(placeholder.validity(), /Select child/, 'A required field cannot treat an empty placeholder as a selected person')
placeholder.props.required = false
placeholder.render()
assert.equal(placeholder.validity(), '', 'Optional placeholder selections remain valid')

// Check that all admin person pickers use the shared component, not an
// unsearchable native select. Non-person selectors deliberately stay native.
for (const [path, labels] of [
  ['app/admin/registrations/page.tsx', ['Child', 'Volunteer / guardian']],
  ['app/components/AdminClassCreateForm.tsx', ['Assigned Teacher', 'Add co-teacher', 'Add student teacher']],
  ['app/components/ClassTeachingRequestReview.tsx', ['Assigned Teacher', 'Add co-teacher', 'Add student teacher']],
  ['app/admin/groups/page.tsx', ['Add a user']],
  ['app/admin/newsletters/IndividualEmailComposer.tsx', ['To']],
  ['app/admin/payments/page.tsx', ['Family *']],
  ['app/components/FeeAdjustments.tsx', ['Family']],
  ['app/components/HistoricalClassRefund.tsx', ['Child']]
]) {
  const file = ts.createSourceFile(path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found = []
  function visit(node) {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText(file) === 'SearchSelect') {
      const label = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === 'label')
      if (label?.initializer && ts.isStringLiteral(label.initializer)) found.push(label.initializer.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  for (const label of labels) assert.ok(found.includes(label), `${path} must use SearchSelect for ${label}`)
}
console.log('SearchSelect name/email/grade search, keyboard controls, empty results, clearing, required/disabled fields, changing options, and admin picker coverage passed.')
