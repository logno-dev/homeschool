import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
function load(path, mocks = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }
  })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Request, console, ...globals,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name)
  })
  return module.exports
}

const phone = load('lib/phone.ts')
const contactFields = load('app/components/RegistrationEmergencyContact.tsx', { '@/lib/phone': phone })
const Resume = load('app/components/ResumeRegistration.tsx', {
  'next/navigation': { useRouter: () => ({}) },
  './RegistrationEmergencyContact': contactFields,
  '@/lib/phone': phone
}).default

const contact = { name: 'Offsite Contact', phone: '(555) 123-4567' }
const markup = renderToStaticMarkup(React.createElement(Resume, {
  sessionId: 'session', requiresEmergencyContact: true, initialEmergencyContact: contact
}))
assert.match(markup, /Emergency contact name/)
assert.match(markup, /Emergency contact phone/)
assert.match(markup, /value="Offsite Contact"/)
assert.match(markup, /value="\(555\) 123-4567"/)
assert.doesNotMatch(renderToStaticMarkup(React.createElement(Resume, { sessionId: 'session' })), /<input/)

let submitted
const registration = { childId: 'child', scheduleId: 'schedule', status: 'registered' }
const status = {
  registrationState: 'in_progress',
  heldClassRegistrations: [{ registration, schedule: { period: 'first' }, classTeachingRequest: { className: 'Class' }, classroom: { name: 'Room' } }],
  classRegistrations: [], heldVolunteerAssignments: [], volunteerAssignments: [], existingVolunteerCoverage: []
}
const resume = load('app/api/registration/resume/route.ts', {
  '@/lib/server-auth': { getAuthenticatedUserSession: async () => ({ session: { user: { id: 'guardian' } } }) },
  '@/lib/registration-status': { getRegistrationStatus: async () => status },
  '../batch-register/route': { POST: async request => {
    submitted = await request.json()
    return Response.json({ success: true })
  } }
}).POST

async function submit(body) {
  const response = await resume(new Request('http://localhost/api/registration/resume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'session', ...body })
  }))
  assert.equal(response.status, 200)
}

await submit({ emergencyContact: contact, registrations: [{ childId: 'someone-else' }] })
assert.deepEqual(submitted.emergencyContact, contact)
assert.equal(submitted.registrations[0].childId, 'child', 'Selections must still come from saved family registrations')

registration.emergencyContact = 'Saved Contact'
registration.emergencyPhone = '(555) 987-6543'
await submit({})
assert.deepEqual(submitted.emergencyContact, { name: 'Saved Contact', phone: '(555) 987-6543' })
await submit({ emergencyContact: contact })
assert.deepEqual(submitted.emergencyContact, contact, 'New contact details should override saved details')

const teachingRows = ['student_teacher', 'student_co_teacher'].map(role => ({
  registration: { childId: role, scheduleId: 'teaching-schedule', status: 'registered', role },
  schedule: { period: 'third' }, classTeachingRequest: { className: 'Student-led class' }, classroom: { name: 'Room' }
}))
status.classRegistrations = teachingRows
await submit({ emergencyContact: contact })
assert.equal(submitted.registrations.length, 1, 'Automatic student teaching entries must not be resubmitted as enrollments')
assert.equal(submitted.registrations[0].childId, 'child', 'Regular held enrollments must still be submitted')

status.heldClassRegistrations = []
await submit({})
assert.deepEqual(submitted.registrations, [], 'A student-teacher-only family must be able to finish registration without enrolling the teacher')

console.log('Registration emergency contact rendering and resume submission passed.')

// Exercise cart submission with persisted hook state, without a browser.
const states = []
let cursor = 0
let responseBody
let responseStatus
let toast
const context = {
  pendingRegistrations: [{ childId: 'child', scheduleId: 'schedule', className: 'Class', period: 'first' }],
  pendingVolunteerAssignments: [],
  conflicts: [{ type: 'class', message: 'Previous conflict' }],
  getTotalPendingRegistrations: () => 1,
  getVolunteerRequirements: () => ({ requiredHours: 1, fulfilledHours: 1, periodsWithStudents: ['first'] }),
  isVolunteerRequirementsMet: () => true,
  setConflicts: value => { context.conflicts = value }
}
const Cart = load('app/components/RegistrationCart.tsx', {
  react: {
    useState: initial => {
      const index = cursor++
      if (!(index in states)) states[index] = initial
      return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
    },
    useRef: value => ({ current: value }),
    useEffect: () => {}
  },
  './RegistrationContext': { useRegistration: () => context },
  './ToastContainer': { useToast: () => ({ showSuccess: () => {}, showError: (title, message) => { toast = { title, message } } }) },
  '@/lib/phone': phone,
  './RegistrationEmergencyContact': contactFields,
  './Modal': { default: ({ isOpen, children }) => isOpen ? children : null, __esModule: true },
  './PaymentForm': { PaymentForm: () => null }
}, {
  fetch: async () => ({ status: responseStatus, ok: false, json: async () => responseBody })
}).default

function renderCart() {
  cursor = 0
  return Cart({ sessionId: 'session', children: [], initialEmergencyContact: contact })
}
function findButton(element, text) {
  if (!element || typeof element !== 'object') return
  if (element.type === 'button' && JSON.stringify(element.props.children).includes(text)) return element
  for (const child of [element.props?.children].flat(Infinity)) {
    const match = findButton(child, text)
    if (match) return match
  }
}

const openCart = renderCart().props.children.find(element => element?.props?.className?.includes('fixed bottom'))
openCart.props.children.props.onClick()
let submitButton = findButton(renderCart(), 'Submit Registration')
assert.equal(submitButton.props.disabled, false, 'A previous conflict must not permanently disable submission')
responseStatus = 400
responseBody = { error: 'Emergency contact name and phone are required for the family' }
await submitButton.props.onClick()
assert.equal(toast.title, 'Registration failed', 'Generic 400 errors are not volunteer requirement failures')
assert.equal(toast.message, responseBody.error)
assert.match(renderToStaticMarkup(renderCart()), /role="alert"[^>]*>Emergency contact name and phone are required/)

responseStatus = 409
responseBody = { conflicts: [{ type: 'class', message: 'The selected class is full.' }] }
await findButton(renderCart(), 'Submit Registration').props.onClick()
assert.match(renderToStaticMarkup(renderCart()), /The selected class is full\./)
assert.equal(findButton(renderCart(), 'Submit Registration').props.disabled, false)
console.log('Cart server errors remain visible and conflict submissions can be retried.')
