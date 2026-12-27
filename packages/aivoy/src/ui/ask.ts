/** "Ask Juniper", and not "Ask Ask Aivoy" for a name that already starts with it. */
export const ask = (name: string) => (/^ask\s/i.test(name) ? name : `Ask ${name}`);
