import { bookingUrl } from '../services/site';

const handles = [
  'Routine questions, product and booking details',
  'Text, voice notes, and images',
  'After-hours messages, day and night',
  'A voice and rules you set, with handoff to your team when a person is needed',
  'A private workspace where you see every conversation',
];

const steps = [
  ['Build your brief', 'Tell Orin your channels, voice, responsibilities, and escalation rules.'],
  ['Book a walkthrough', 'We map ORIN AI to your actual workflow, so the scope is clear before anything goes live.'],
  ['Go live', 'Your private workspace opens, approved channels connect, and Orin starts answering.'],
];

export function PlanSection() {
  return (
    <section id="plan" className="roi-section plan-section" aria-labelledby="plan-title">
      <div className="roi-shell">
        <header className="roi-heading">
          <div>
            <span className="roi-eyebrow">The plan</span>
            <h2 id="plan-title">One plan. ₱15,000 a month.</h2>
            <p>
              We first map your channels, business knowledge, reply rules, voice, and human escalation.
              Nothing goes live until the scope is clear.
            </p>
          </div>
        </header>

        <div className="plan-grid">
          <article className="plan-card">
            <h3>What Orin handles</h3>
            <ul>
              {handles.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <p className="roi-note">
              Works with Facebook, Messenger, Instagram, TikTok, Airbnb, Shopee, Lazada, Shopify, and your website.
              The exact setup depends on the access each platform provides to your business.
            </p>
          </article>

          <article className="plan-card">
            <h3>How it starts</h3>
            <ol>
              {steps.map(([title, detail]) => <li key={title}><strong>{title}</strong><span>{detail}</span></li>)}
            </ol>
            <div className="plan-cta">
              <a className="plan-cta__primary" href={bookingUrl} target="_blank" rel="noopener noreferrer">Book a walkthrough</a>
              <a href="#build">Build my brief first</a>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}
