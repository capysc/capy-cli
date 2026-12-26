/** What an agent needs to know to run a flow with only this CLI installed. */
export const flowGuide = [
  'A flow gets or changes the credentials of one provider, or asks a person for values. Use one only for that part of your work. Reading a saved value in code needs no flow: run the app with capy run.',
  'Read the app first. Work out which variables it needs, which provider makes them, and which of the provider’s API requests get them. Prefer the narrowest permission the app needs.',
  'connector says how a person signs in to this provider and which addresses Capy may contact. If connector is null, write one from the provider’s official docs in the shape of connectorExample, save it as a JSON file and pass it with --connector. A person approves it in Keep. Never put a secret in it.',
  'If no provider is involved, because the person will type the value or pick one already in Capy, use "connector":null in the plan and skip the connector. Nobody signs in, and the flow is ready as soon as the person opens it.',
  'Write a plan file: {"version":2,"action":"add","connector":{"id":"ID","version":VERSION},"save":["VARIABLE"],"steps":[{"id":"short-id","title":"What the person sees"}]}. Use action edit to replace values that already exist. The steps are yours, in the order you will do them. They cannot change after the flow starts. Make the first one signing in and the last one saving.',
  'capy flow start --plan PLAN.json --json returns the flow id and prints a Keep link on stderr. Give the person that whole link at once. They approve and sign in there. You never see the sign-in.',
  'Put the same steps in your own task list before you give the link, with the same titles and order, so the person sees them in your app and in Keep. Update your list from the steps every reply of capy flow status and capy flow wait returns. Mark a step done only when Capy says succeeded.',
  'capy flow wait FLOW --json returns when something changes. Continue when status is ready.',
  'For each variable a person could look up on a website, add its page to the plan: "find":{"VARIABLE":{"page":"URL","line":"Where to go on that page"}}. Keep shows it if the person sets the value manually. line can be left out.',
  'While a person approves the connector, signs in or answers capy flow ask, Keep also offers Set manually. They then give every value that is still missing, at your last step, and the steps before it are over. When capy flow status or a reply says manual is true, go straight to capy flow save. Never pass a name in entered with --value, even if it is not a secret. If a variable in the plan has no value yet, use capy flow enter.',
  'capy flow enter FLOW --step ID --variable VARIABLE --json asks the person in Keep to type one value or pick one already in Capy. Use it for a value only the person has, when the person wants to give it, or when the provider’s API can’t make it. You never see the value. If it comes from a provider’s website, add --service ID, --page URL for the page that shows it, and --line TEXT that names the site to open and where to go on it, because Keep can only link to some providers. The person has 15 minutes, and then the flow ends and loses what it holds. So ask for these values before you make a credential.',
  'capy flow fetch FLOW URL --step ID --json sends a request with the person’s sign-in added. Use --method and --body for JSON, as the provider’s API docs describe. You see a reply only for the lookups listed in connector.show, with exactly that address and no query. Everything else comes back hidden.',
  'To make a credential, add --save FIELD=VARIABLE, where FIELD is where the reply holds it (check the provider’s API docs first), and --made NAME, the name it will have at the provider. Capy keeps it encrypted and never prints it. If the reply says reused, this flow already made it, so do not make another.',
  'SAVED_FIELD_MISSING means the provider made it but FIELD was wrong, so its value is lost. fields lists the names the reply had. CREDENTIAL_UNCONFIRMED means one may already exist at the provider. In both cases repeat the request with the right FIELD and --again. Capy asks the person in Keep to delete the earlier one first.',
  'For each value that is not secret, use what the provider or the app already gives. If you have a sensible guess, suggest it and say it is a guess. If there is no good guess, or several are equally good, ask, in your chat with the person if you can. Never ask for a secret in your chat or with capy flow ask. Use capy flow enter.',
  'capy flow ask FLOW --step ID --question TEXT --option VALUE=LABEL --json asks the person in Keep to choose from a list.',
  'capy flow save FLOW --step ID --code FILE --json asks the person once to save everything in the plan. Add --value VARIABLE=VALUE for each value that is not secret. It is your suggestion, and the person can change it in Keep. If it only works with a fixed ending, add --ending VARIABLE=TEXT. changed in the reply names each value the person changed, so read it from the app instead of repeating yours. FILE holds the commands or code you used in this flow, with variable names in place of any value, up to 24 KB. It is kept encrypted with the flow.',
  'ask, enter, save and --again wait for the person. If the reply says waiting, run the same command again.',
  'When you save, a variable may already have another value in Capy, because it existed before an add or someone changed it during the flow. Capy then asks the person in Keep which one to keep. You can’t answer this for them. saved in the reply lists only what was saved. For any other name in the plan the person kept the value Capy had, so read that one from the app.',
  'If the person says no, nothing is saved. leftover names each credential that still exists at the provider. Tell the person so they can delete it. Do the same for unconfirmed. If signedOut is false, tell them to remove Capy’s access at the provider.',
  'If you were interrupted, check capy flow status first. While the flow is not terminal, carry on with it. It still holds what it made. Once a flow ends without saving, what it held is gone, and a new flow makes a new credential. Tell the person about every name in leftover, unconfirmed or held of the flow that ended, and about one you were making when it stopped, because each may still exist at the provider. If the save itself failed, check whether the variable was saved before you say so.',
] as const;

export const connectorExample = {
  connector: 3, id: 'example', service: 'example', label: 'Example', version: 1, addresses: ['https://api.example.com'],
  signIn: [
    { do: 'open', url: 'https://api.example.com/oauth/authorize',
      query: { client_id: 'PUBLIC_CLIENT_ID', response_type: 'code', redirect_uri: '{redirect}', state: '{oauth.state}',
        code_challenge: '{oauth.challenge}', code_challenge_method: 'S256' },
      expect: { state: '{oauth.state}' }, hold: { code: 'code' } },
    { do: 'send', method: 'POST', url: 'https://api.example.com/oauth/token',
      form: { grant_type: 'authorization_code', client_id: 'PUBLIC_CLIENT_ID', redirect_uri: '{redirect}', code: '{code}', code_verifier: '{oauth.verifier}' },
      hold: { access_token: 'access_token' } },
  ],
  signOut: [], headers: { Authorization: 'Bearer {access_token}' },
  show: [{ method: 'GET', url: 'https://api.example.com/projects' }],
} as const;
