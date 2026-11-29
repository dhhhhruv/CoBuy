const { AppError } = require('../middleware/errorHandler');

function readContact(value, type) {
  if (value == null || value === '') return null;
  const pattern = type === 'phone' ? /^\+?[\d ()-]{7,24}$/ : /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (
    typeof value !== 'string' ||
    value.length > 100 ||
    !pattern.test(value.trim()) ||
    (type === 'phone' && !/^\d{7,15}$/.test(value.replace(/\D/g, '')))
  ) {
    throw new AppError('Enter a valid business ' + type + '.', 400, 'INVALID_CONTACT');
  }
  return value.trim();
}
module.exports = { readContact };
