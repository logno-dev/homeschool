import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
function load(path, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }
  })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Request, console,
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

console.log('Registration emergency contact rendering and resume submission passed.')
