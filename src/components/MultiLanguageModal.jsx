import { useState } from 'react';
import { SUPPORTED_LANGUAGES } from '../constants/languages';
import { Modal } from './ui/Modal';
import './MultiLanguageModal.css';

export { SUPPORTED_LANGUAGES };

export function MultiLanguageModal({ isOpen, onClose, selectedLanguage, onSelectLanguage }) {
  const [search, setSearch] = useState('');

  if (!isOpen) return null;

  const filtered = SUPPORTED_LANGUAGES.filter(
    (l) =>
      l.name.toLowerCase().includes(search.toLowerCase()) ||
      l.nativeName.toLowerCase().includes(search.toLowerCase()) ||
      l.code.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="lang-modal-title"
      describedBy="lang-modal-subtitle"
      overlayClassName="lang-modal-overlay"
      containerClassName="lang-modal-container"
    >
      <div className="lang-modal-header">
        <div className="lang-modal-title">
          <span className="lang-title-icon" aria-hidden="true">🌐</span>
          <div>
            <h2 id="lang-modal-title">Multi-Language Settings <span className="phase-pill">Phase 14</span></h2>
            <p id="lang-modal-subtitle" className="lang-subtitle">Select your preferred native language for AI responses &amp; voice input</p>
          </div>
        </div>
        <button type="button" className="lang-modal-close" onClick={onClose} aria-label="Close language settings">✕</button>
      </div>

      <div className="lang-search-bar">
        <span className="lang-search-icon" aria-hidden="true">🔍</span>
        <input
          type="text"
          className="lang-search-input"
          aria-label="Search supported languages"
          placeholder="Search 16+ internationally recognized languages (e.g. Hindi, French, Spanish)..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {search && (
          <button type="button" className="btn-clear-lang-search" onClick={() => setSearch('')} aria-label="Clear language search">✕</button>
        )}
      </div>

      <div className="lang-modal-body">
        <div className="lang-grid">
          {filtered.map((lang) => {
            const isSelected = (selectedLanguage || 'en') === lang.code;
            return (
              <button
                key={lang.code}
                type="button"
                className={`lang-card ${isSelected ? 'selected' : ''}`}
                aria-pressed={isSelected}
                onClick={() => {
                  onSelectLanguage(lang.code);
                  onClose();
                }}
              >
                <div className="lang-card-top">
                  <span className="lang-flag" aria-hidden="true">{lang.flag}</span>
                  <div className="lang-names">
                    <span className="lang-name-en">{lang.name}</span>
                    <span className="lang-name-native">{lang.nativeName}</span>
                  </div>
                  {isSelected && <span className="lang-selected-check">✓ Active</span>}
                </div>
                <p className="lang-desc">{lang.desc}</p>
              </button>
            );
          })}
        </div>
      </div>

      <div className="lang-modal-footer">
        <span>💡 Voice speech input (🎤) and AI text output automatically adapt to your selected language!</span>
      </div>
    </Modal>
  );
}
