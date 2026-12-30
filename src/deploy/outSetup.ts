/** Asks a person for a new target's settings, with the questions its connector declares. Knows no provider. */
import inquirer from 'inquirer';
import { OptionUse, type Out, type OutPlace } from '../flow/connector';
import { placeFor } from './outAdapter';
import { ownAddressProblem } from './outSend';

const usable = ({ options }: OutPlace): readonly string[] => Object.keys(options).filter(name => options[name] !== OptionUse.Unused);

/** What a place is called in the list: the questions that only it needs answered. */
function placeName(out: Out, place: OutPlace): string {
  const own = usable(place).filter(name => place.options[name] === OptionUse.Required && !out.places.every(({ options }) => options[name] === OptionUse.Required));
  return (own.length ? own : usable(place)).map(name => out.asks[name]).join(', ');
}

async function choosePlace(out: Out, label: string, existing: Readonly<Record<string, string>>): Promise<OutPlace> {
  if (out.places.length === 1) return out.places[0];
  const current = placeFor(out, existing);
  const { place } = await inquirer.prompt([{ type: 'list', name: 'place', message: `Which setting names the place in ${label}?`,
    choices: out.places.map((value, i) => ({ name: placeName(out, value), value: i })), default: current ? out.places.indexOf(current) : 0 }]);
  return out.places[place];
}

export async function askForOptions(out: Out, label: string, existing: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const place = await choosePlace(out, label, existing);
  const problem = (name: string, answer: string): string | true => {
    if (!answer.trim()) return place.options[name] === OptionUse.Required ? 'this one is needed' : true;
    return typeof out.address !== 'string' && name === out.address.option ? ownAddressProblem(answer) ?? true : true;
  };
  const answers: Record<string, string> = await inquirer.prompt(usable(place).map(name => ({
    type: 'input', name, message: `${out.asks[name]}:`, default: existing[name], validate: (answer: string) => problem(name, answer) })) as never);
  return Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, answer.trim()] as const).filter(([, answer]) => answer !== ''));
}
