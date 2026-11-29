import React, { useEffect } from 'react';
import { X } from 'lucide-react';

/**
 * Shared Admin edit/view modal shell supporting backdrop click and Escape-to-close.
 */
export const AdminModal = ({ isOpen, title, onClose, size = 'md', children }) => {
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal-box${size === 'lg' ? ' modal-lg' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>{title}</h3>
          <button type="button" onClick={onClose} className="btn-icon" aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};

/**
 * Run a cloud sync mutation after the modal has already closed and report status via toast.
 */
export const syncSaveWithToast = async (task, showToast, { isEditing, label, lowerLabel }) => {
  try {
    const res = await task();
    if (res && res.ok) {
      showToast(
        isEditing ? `${label} updated & synced to Cloud!` : `New ${lowerLabel} added & synced to Cloud!`,
        'success'
      );
    } else {
      showToast(`Saved locally — pending Cloud Sync (${res?.error || 'Offline'})`, 'warning');
    }
  } catch (err) {
    showToast(`Saved locally — pending Cloud Sync (${err?.message || 'Offline'})`, 'warning');
  }
};

/**
 * Run a cloud delete mutation after ConfirmModal has already closed and report status via toast.
 */
export const syncDeleteWithToast = async (task, showToast, message) => {
  try {
    await task();
    showToast(message, 'info');
  } catch (err) {
    showToast(`${message} locally — queued for Cloud Sync`, 'warning');
  }
};
