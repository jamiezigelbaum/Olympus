import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const logCanaries = {
  name: 'MauveThistle',
  message: 'AmberStarling',
  stack: 'IndigoClover',
  own: 'SilverWren',
  cause: 'CopperFinch',
  deepCause: 'VioletSparrow',
  deepestCause: 'GoldenSedge',
};

const engineFile = fileURLToPath(new URL('../src/engine/index.ts', import.meta.url));

const textForms = {
  alone: (word: string) => word,
  afterBreak: (word: string) => `\n    at ${word}`,
  functionName: (word: string) => `    at ${word} (${engineFile}:1:2)`,
  pathSegment: (word: string) => `    at ${join(engineFile, '..', word, 'index.ts')}:1:2`,
  missingFile: (word: string) => `    at ${join(engineFile, '..', word + '.ts')}:1:2`,
  wholeStack: (word: string) => `at ${word} (${engineFile}:2:1)`,
};

class NamedFault extends Error {}
class InvalidNamedFault extends Error {}
Object.defineProperty(InvalidNamedFault, 'name', { value: 'invalid class name' });

function decoratedError(
  ErrorClass: new (message?: string, options?: ErrorOptions) => Error,
  format: (word: string) => string,
  cause?: unknown,
): Error {
  const error = new ErrorClass(format(logCanaries.message), { cause });
  error.name = format(logCanaries.name);
  error.stack = format(logCanaries.stack);
  Object.assign(error, {
    constructorName: format(logCanaries.own),
    errorClass: format(logCanaries.own),
    frame: format(logCanaries.own),
  });
  return error;
}

function aggregateFault(): AggregateError {
  const errors = Object.values(textForms).map((format) => {
    const deepest = new Error(format(logCanaries.deepestCause));
    deepest.stack = format(logCanaries.deepestCause);
    const middle = new NamedFault(format(logCanaries.cause), { cause: deepest });
    middle.name = format(logCanaries.deepestCause);
    middle.stack = format(logCanaries.cause);
    const cause = new Error(format(logCanaries.deepCause), { cause: middle });
    cause.name = format(logCanaries.cause);
    cause.stack = format(logCanaries.deepCause);
    return decoratedError(NamedFault, format, cause);
  });
  const result = new AggregateError(errors, logCanaries.message, { cause: errors[0] });
  result.name = logCanaries.name;
  result.stack = textForms.wholeStack(logCanaries.stack);
  return result;
}

const scalarNumber = [...logCanaries.message].reduce(
  (value, letter) => value * 2 + letter.charCodeAt(0),
  0,
);

export const logFaults = {
  aggregate: aggregateFault,
  error: () => decoratedError(Error, textForms.afterBreak),
  subclass: () => decoratedError(NamedFault, textForms.functionName),
  invalidClass: () => decoratedError(InvalidNamedFault, textForms.alone),
  string: () => textForms.functionName(logCanaries.message),
  number: () => scalarNumber,
  null: () => null,
  object: () => ({ toString: () => logCanaries.own }),
  getter: () => ({
    get stack(): never {
      throw new Error(logCanaries.stack);
    },
  }),
};

export const logNeedles = [...Object.values(logCanaries), String(scalarNumber)];
