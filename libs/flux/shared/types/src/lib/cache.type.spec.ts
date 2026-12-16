import { validateCacheKeyNameOrThrow } from './cache.type';

describe('cache-type', () => {
	it('should validate a cache key name with letters, numbers and dashes', () => {
		expect(validateCacheKeyNameOrThrow('rAnD0M-cache-key')).toBeTruthy();
	});

	it('should not validate a cache key name with colons', () => {
		expect(() => validateCacheKeyNameOrThrow('key:name')).toThrowError('Cache key name cannot contain :');
	});

	it('should not validate a cache key name with slashes', () => {
		expect(() => validateCacheKeyNameOrThrow('key/name')).toThrowError('Cache key name cannot contain /');
	});

	it('should not validate a cache key name with special characters', () => {
		expect(() => validateCacheKeyNameOrThrow('cache-&key')).toThrowError('Cache key name can only contain letters, numbers and dashes (\'-\')');
		expect(() => validateCacheKeyNameOrThrow('#key')).toThrowError('Cache key name can only contain letters, numbers and dashes (\'-\')');
		expect(() => validateCacheKeyNameOrThrow('cach+e')).toThrowError('Cache key name can only contain letters, numbers and dashes (\'-\')');
		expect(() => validateCacheKeyNameOrThrow('cach$e')).toThrowError('Cache key name can only contain letters, numbers and dashes (\'-\')');
	});

	it('should not validate a cache key name longer than 100 characters', () => {
		expect(() => validateCacheKeyNameOrThrow('a'.repeat(101))).toThrowError('Cache key name cannot be longer than 100 characters');
		expect(validateCacheKeyNameOrThrow('a'.repeat(100))).toBeTruthy();
	});
});
